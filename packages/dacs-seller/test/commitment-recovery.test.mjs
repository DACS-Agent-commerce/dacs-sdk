import test from'node:test';
import assert from'node:assert/strict';
import * as core from'@kynesyslabs/dacs';
import { bindCommitmentWindow } from '../src/devnet-demo/commitment-window.mjs';
import { createAbandonedPurchaseState, ABANDONED_PURCHASE_MS } from '../src/dacs/abandoned-purchase.mjs';
import {commitmentFixture}from'./helpers/commitment-fixture.mjs';
import {agentSigning}from'./helpers/agent-signing.mjs';
import {finalizedCommitmentReader} from './helpers/finalized-commitment-reader.mjs';
import {anchorFixture}from'./helpers/anchor-isolated-fixture.mjs';
import {provableEnds}from'./helpers/transport-tries.mjs';
import {INACTIVE_FORK_NETWORK_INFO}from'./helpers/network-info.mjs';
import {readbackFixture}from'./helpers/sr2-readback-fixture.mjs';
import {seller,buyer,JOB,NOW}from'./helpers/protocol-fixture.mjs';
import {localAnchor,signAnchorWrite}from'./helpers/local-anchor-fixture.mjs';
import {contributionVerifier,agreementInput}from'../src/dacs/purchase-protocol.mjs';
import {agreementCreateProjection as projection}from'./helpers/agreement-create-projection.mjs';
import {createSellerAgent}from'../src/dacs/seller-agent.mjs';
import {fixtureListing,fixtureIdentityBundle}from'./fixtures/listings.mjs';
import {isDeadRefusedCreate,isProvenUnsignedAbsence,provenUnsignedAbsence}from'../src/dacs/native-dem-delivery-consumer.mjs';

const JOB2='01J8N4YV7YVYQ4DB7M8T4C7W0B';
async function secondEarlyRequest(f,agent){
 const request=await f.proposal(agent,JOB2),response=await agent.receiveProposal(request);
 assert.equal(response.disposition,'complete');
 const agreement=await core.finalizeFixedPriceAgreementContributions(request.proposal.plan,[request.proposal.buyerContribution,response.contribution],contributionVerifier);
 return{jobId:JOB2,agreement,signedProjection:projection(agreement)};
}
for(const entry of ['commit','readCommitment','reconcileTransport'])test(`broken Agreement signatures keep the early slot through ${entry} and restart`,async t=>{
 const f=await commitmentFixture(t,{early:true}),{agent,agreement}=await f.prepare(),next=await secondEarlyRequest(f,agent);
 assert.equal((await agent.commitOnSignature({jobId:JOB,agreement,signedProjection:projection(agreement)})).status,'commitment-held');
 const broken=structuredClone(agreement),signature=broken.signatures[0].value;
 broken.signatures[0].value=(signature[0]==='A'?'B':'A')+signature.slice(1);
 assert.equal(core.contentHash(broken),core.contentHash(agreement));f.controls.agreement.artifact=broken;
 if(entry==='reconcileTransport'){
  const body={jobId:JOB},answer=await agent.reconcileTransport({request:commitmentRequest(agent,core.contentHash(agreement)),body,rawBody:Buffer.from(JSON.stringify(body))});
  assert.equal(answer.disposition,'indeterminate');
 }else await assert.rejects(agent[entry]({jobId:JOB}),e=>e.code==='commitment_failed'&&e.message==='commitment_failed'&&/signature/.test(e.cause?.message));
 await assert.rejects(agent.commitOnSignature(next),e=>e.code==='seller_signature_buyer_unresolved');assert.equal(f.local.writes.length,1);
 agent.close();const fresh=await f.open();await assert.rejects(fresh.commitOnSignature(next),e=>e.code==='seller_signature_buyer_unresolved');assert.equal(f.local.writes.length,1);
});
for(const read of ['Agreement','commitment'])test(`indeterminate ${read} read keeps the early slot`,async t=>{
 const f=await commitmentFixture(t,{early:true}),{agent,agreement}=await f.prepare(),next=await secondEarlyRequest(f,agent);
 await agent.commitOnSignature({jobId:JOB,agreement,signedProjection:projection(agreement)});
 if(read==='Agreement')f.controls.read=async()=>({disposition:'indeterminate'});
 else f.native.readRetained=async()=>({status:'indeterminate',reason:'TEST commitment read unavailable'});
 await assert.rejects(agent.commit({jobId:JOB}));
 await assert.rejects(agent.commitOnSignature(next),e=>e.code==='seller_signature_buyer_unresolved');assert.equal(f.local.writes.length,1);
});
for(const retained of [false,'commit','readCommitment'])test(`authenticated ${retained||'new'} commitment releases the early slot`,async t=>{
 const f=await commitmentFixture(t,{early:true}),{agent,agreement}=await f.prepare(),next=await secondEarlyRequest(f,agent);
 await agent.commitOnSignature({jobId:JOB,agreement,signedProjection:projection(agreement)});
 assert.equal((await agent.commit({jobId:JOB})).status,'committed');
 let current=agent;
 if(retained){
  agent.close();const {createSellerDurableState}=await import('../src/dacs/seller-durable-state.mjs'),{listingPin}=await import('../src/dacs/purchase-protocol.mjs');
  const state=await createSellerDurableState({dir:f.dir,integritySigner:f.config.signer,listingPin:listingPin(f.listing)});
  try{await state.withJob(JOB,()=>state.reserveSignatureCommitment(buyer.claim,JOB));}finally{state.close();}
  current=await f.open();assert.equal((await current[retained]({jobId:JOB})).status,'committed');
 }
 assert.equal((await current.commitOnSignature(next)).status,'commitment-held');assert.equal(f.local.writes.length,2);
});

test('successful native commitment replays exact state after restart and rejects contradictory block time',async t=>{
 const f=await commitmentFixture(t),{agent}=await f.prepare();assert.equal((await agent.commit({jobId:JOB})).status,'committed');const kept=agent.durableSessionOf(JOB).commitment;agent.close();const fresh=await f.open();assert.equal((await fresh.commit({jobId:JOB})).status,'committed');assert.deepEqual(fresh.durableSessionOf(JOB).commitment,kept);assert.equal(f.local.writes.length,1);
 f.local.controls.read=row=>row.status==='present'?{...row,receipt:{...row.receipt,blockRef:{...row.receipt.blockRef,timestamp:row.receipt.blockRef.timestamp+1000}}}:row;
 await assert.rejects(fresh.commit({jobId:JOB}),e=>e.code==='commitment_changed');assert.deepEqual(fresh.durableSessionOf(JOB).commitment,kept);
 for(const stage of ['delivered','copies-exchanged'])for(const failing of [false,true])await t.test(`native commitment readback preserves ${stage} on ${failing?'failure':'success'}`,async child=>{
 const f=await commitmentFixture(child),{agent}=await f.prepare();await agent.commit({jobId:JOB});agent.close();
 const {createSellerDurableState}=await import('../src/dacs/seller-durable-state.mjs');const {listingPin}=await import('../src/dacs/purchase-protocol.mjs');
 const state=await createSellerDurableState({dir:f.dir,integritySigner:f.config.signer,listingPin:listingPin(f.listing)});
 try{await state.withJob(JOB,session=>{session.stage=stage;state.saveSession(session);});}finally{state.close();}
 const fresh=await f.open();if(failing){f.controls.read=async()=>({disposition:'indeterminate',reason:'TEST read unavailable'});await assert.rejects(fresh.commit({jobId:JOB}),e=>e.code==='substrate_unavailable');}else assert.equal((await fresh.commit({jobId:JOB})).status,'committed');
 assert.equal(fresh.stageOf(JOB),stage);assert.equal(f.local.writes.length,1);
});
});
for(const finalizedReadback of[false,true])test(`real publisher retries unsigned pre-intent absence once and ${finalizedReadback?'accepts finalized readback':'holds included readback after restart'}`,async t=>{
 const publisher=await anchorFixture({now:()=>NOW}),f=await commitmentFixture(t,{publisher:publisher.open()}),{agent}=await f.prepare();publisher.source.readRpc=async()=>({result:503,response:null,require_reply:false,extra:null});
 let failure;try{await agent.commit({jobId:JOB});}catch(error){failure=error;}assert.equal(failure?.code,'commitment_failed');assert.equal(publisher.journal.rows.size,0);assert.equal(publisher.captured.length,0);agent.close();
 publisher.source.readRpc=async()=>({result:200,response:0,require_reply:false,extra:null});publisher.source.binding=async()=>({disposition:'included'});publisher.source.observeBinding=async()=>publisher.source.transportBinding;
 publisher.controls.request=async request=>{const signed=structuredClone(request.transaction);signed.hash=core.sha256Hex(JSON.stringify(signed.content));signed.signature={type:'ed25519',data:'0x'+seller.signBytes(Buffer.from(signed.hash)).toString('hex')};const backend=readbackFixture({signedTransaction:signed,observedAt:NOW});let reader=backend.adapter;if(finalizedReadback){const finalized=finalizedCommitmentReader(backend.adapter,{claim:seller.claim,sign:seller.signBytes});finalized.record({logicalAddress:backend.logicalAddress,artifact:backend.artifact,signedProjection:signed,blockRef:{id:backend.state.block.hash,height:String(backend.state.block.number),timestamp:NOW}});reader=finalized;}Object.assign(publisher.controls.reader,reader);await publisher.sourceJournal.put('TEST accepted',{stage:'observed',hash:signed.hash,signedTransaction:signed});return{success:true,data:{hash:signed.hash,writeProof:{disposition:'included'}}};};
 const fresh=await f.open(),included=error=>error.code==='commitment_failed'&&error.message==='commitment_failed'&&/exact finalized SR-2 binding/.test(error.cause?.message);
 if(finalizedReadback){assert.equal((await fresh.commit({jobId:JOB})).status,'committed');assert.equal(publisher.captured.length,1);return;}
 await assert.rejects(fresh.commit({jobId:JOB}),included);assert.equal(publisher.captured.length,1);
 const retained=await publisher.open().readRetained({logicalAddress:core.finalityCommitmentAddress(JOB),artifactKind:'FinalityCommitmentRecord',fresh:true});
 assert.equal(retained.status,'present');assert.equal(retained.receipt.state,'included');assert.equal(publisher.journal.rows.size,1);
 fresh.close();await assert.rejects((await f.open()).commit({jobId:JOB}),included);assert.equal(publisher.captured.length,1);
});
for(const early of[false,true])test(`early commitment ${early?'enabled':'disabled'} is explicit and never duplicated`,async t=>{
 const f=await commitmentFixture(t,{early}),{agent,agreement}=await f.prepare(),request={jobId:JOB,agreement,signedProjection:projection(agreement)};
 if(!early){await assert.rejects(agent.commitOnSignature(request),e=>e.code==='signature_commitment_disabled');assert.equal(f.local.writes.length,0);return;}
 f.controls.agreement=null;assert.equal((await agent.commitOnSignature(request)).status,'commitment-held');assert.equal((await agent.commitOnSignature(request)).status,'commitment-held');assert.equal(f.local.writes.length,1);
});
// An early attempt that persisted its intent but published no CREATE (wallet
// refusal, transient read, restart) must still sign on the retry once the
// seller holds an authenticated proof that nothing was signed.
test('an early commitment whose first publish signed nothing signs once on the authenticated retry',async t=>{
 const f=await commitmentFixture(t,{early:true}),{agent,agreement}=await f.prepare(),request={jobId:JOB,agreement,signedProjection:projection(agreement)};
 const absent=f.native.readRetained,publish=f.native.publish;let publishes=0;
 f.native.readRetained=async input=>{const out=await absent(input);return out.status==='absent'?provenUnsignedAbsence('TEST no seller-signed intent'):out;};
 f.native.publish=async input=>{publishes+=1;if(publishes===1)throw new Error('TEST wallet refused');return publish(input);};
 let failure;try{await agent.commitOnSignature(request);}catch(error){failure=error;}
 assert.equal(failure?.code,'commitment_failed');assert.equal(f.local.writes.length,0);agent.close();
 const fresh=await f.open(),retried=await fresh.commitOnSignature(request);
 assert.equal(retried.status,'commitment-held');assert.equal(publishes,2,'the proven-unsigned retry publishes exactly once');assert.equal(f.local.writes.length,1);
});
// DACS-3 §8.5.2: the pre-anchor notAfter check uses the current clock. A retry
// that signed no CREATE is a new publication and cannot inherit a provisional
// time from an attempt made while the Listing was still live.
test('a retry that signed no commitment CREATE cannot publish after the Listing expired',async t=>{
 const f=await commitmentFixture(t),{agent}=await f.prepare(),absent=f.native.readRetained,publish=f.native.publish;
 f.native.readRetained=async input=>{const out=await absent(input);return out.status==='absent'?provenUnsignedAbsence('TEST no seller-signed intent'):out;};
 f.native.publish=async()=>{throw new Error('TEST wallet refused');};
 await assert.rejects(agent.commit({jobId:JOB}),e=>e.code==='commitment_failed');assert.equal(f.local.writes.length,0);agent.close();
 f.native.publish=publish;f.advance(f.listing.validity.notAfter-NOW+1);
 const fresh=await f.open();
 await assert.rejects(fresh.commit({jobId:JOB}),e=>e.code==='commitment_failed'&&e.message==='commitment_failed'&&/provisional time checks/.test(e.cause?.message));
 assert.equal(f.local.writes.length,0,'a commitment CREATE is never requested after the Listing expired');
});
// A commitment CREATE the node refused: held while its nonce is free and when another write of the seller took it, and signed once more
// through the seller's check when the chain proves that it can never run (the real publisher, over the injected source).
const refusedCommitment=async (t,early=false)=>{
 let now=()=>NOW;
 const publisher=await anchorFixture({now:()=>now(),signRpc:async()=> 'TEST rpc authentication'}),f=await commitmentFixture(t,{early,publisher:publisher.open()});
 now=f.config.now;
 const {agent,agreement}=await f.prepare(),resends=[];
 // As the host does at a start: the publisher knows the deadline of the job's Agreement, and the node names its signature domain.
 bindCommitmentWindow(publisher.journal,()=>({agreementHash:core.contentHash(agreement),agreement}),f.config.now);
 const {readRpc}=publisher.source;
 publisher.source.readRpc=async(path,body,...rest)=>body?.params?.[0]?.message==='getNetworkInfo'?{result:200,response:INACTIVE_FORK_NETWORK_INFO,require_reply:false,extra:null}:readRpc(path,body,...rest);
 const signCreate=request=>{const signed=structuredClone(request.transaction);signed.content.reference_block=1;signed.hash=core.sha256Hex(JSON.stringify(signed.content));signed.signature={type:'ed25519',data:'0x'+seller.signBytes(Buffer.from(signed.hash)).toString('hex')};return signed;};
 publisher.source.observeBinding=async()=>publisher.source.transportBinding;
 publisher.source.recoverStorageWrite=async({signedTransaction})=>{resends.push(signedTransaction.hash);};
 publisher.source.binding=async({hash})=>({disposition:hash===refusedHash?'pending':'included'});
 const {use,over}=provableEnds(publisher, { identifyUsed: true });
 let refusedHash;
 publisher.controls.request=async request=>{
  const signed=signCreate(request);refusedHash=signed.hash;
  await publisher.journal.put('demo/wallet/lane',{stage:'broadcast-started',hash:signed.hash,signedTransaction:signed});
  await publisher.sourceJournal.put(`source/${signed.hash}`,{stage:'signed',hash:signed.hash,signedTransaction:signed});
  return {success:false,error:{code:'broadcast_rejected'}};
 };
 await assert.rejects(early?agent.commitOnSignature(earlyInput(agreement)):agent.commit({jobId:JOB}),e=>e.code==='commitment_failed');
 assert.equal(publisher.captured.length,1);agent.close();
 const accept=()=>{publisher.controls.request=async request=>{
  const signed=signCreate(request),observedAt=now(),backend=readbackFixture({signedTransaction:signed,observedAt}),finalized=finalizedCommitmentReader(backend.adapter,{claim:seller.claim,sign:seller.signBytes});
  finalized.record({logicalAddress:backend.logicalAddress,artifact:backend.artifact,signedProjection:signed,blockRef:{id:backend.state.block.hash,height:String(backend.state.block.number),timestamp:observedAt}});
  Object.assign(publisher.controls.reader,finalized);await publisher.sourceJournal.put('TEST accepted',{stage:'observed',hash:signed.hash,signedTransaction:signed});
  return {success:true,data:{hash:signed.hash,writeProof:{disposition:'included'}}};
 };};
 const passWindow=async()=>{await over();f.advance(600_000);};
 return {publisher,use,over:passWindow,f,resends,accept,agreement,refused:()=>refusedHash};
};
// The seller reuses the signed commitment. Only its own proof and a due confirmation allow replacement.
const CLOCK_ADVANCES_MS=[0,1000];
for(const advanceMs of CLOCK_ADVANCES_MS)test(`a refused commitment CREATE whose nonce is still free is not signed again, clock ${advanceMs} ms later`,async t=>{
 const {publisher,f}=await refusedCommitment(t);
 for(let attempt=0;attempt<2;attempt++){f.advance(advanceMs);await assert.rejects((await f.open()).commit({jobId:JOB}),e=>e.code==='commitment_failed');}
 assert.equal(publisher.captured.length,1);
});
for(const advanceMs of CLOCK_ADVANCES_MS)for(const restarts of [1,2])test(`a refused commitment CREATE whose nonce another write took is held, and once the chain proves it over signed again once and committed, ${restarts} restart(s) and ${advanceMs} ms later`,async t=>{
 const {publisher,use,over,f,resends,accept,refused}=await refusedCommitment(t);
 use(1);accept();
 const held=await f.open();await assert.rejects(held.commit({jobId:JOB}),{code:'commitment_failed'});held.close();
 assert.equal(publisher.captured.length,1,'a used nonce signs nothing');
 await over();
 for(let restart=0;restart<restarts;restart++){f.advance(advanceMs);const fresh=await f.open();assert.equal((await fresh.commit({jobId:JOB})).status,'committed');fresh.close();}
 assert.equal(publisher.captured.length,2,'one wallet signature for the replacement');assert.deepEqual(resends,[]);
 assert.equal([...publisher.journal.rows.values()].find(row=>row.input?.artifactKind==='FinalityCommitmentRecord').supersedes.hash,refused());
});
// A replacement keeps the record it saved: the request after a stop sends that one and names it, and the next request reads it back.
test('a replacement stopped before its signature commits with its saved time and replays without another signature',async t=>{
 const {publisher,use,over,f,accept,refused}=await refusedCommitment(t),{approval}=publisher.controls,saved=()=>[...publisher.journal.rows.values()].find(row=>row.input?.artifactKind==='FinalityCommitmentRecord');
 use(1);accept();
 const held=await f.open();await assert.rejects(held.commit({jobId:JOB}),{code:'commitment_failed'});held.close();
 assert.equal(publisher.captured.length,1,'a used number signs nothing');
 await over();
 assert.equal(isDeadRefusedCreate(await publisher.open().readRetained({logicalAddress:core.finalityCommitmentAddress(JOB),artifactKind:'FinalityCommitmentRecord',fresh:true})),true,'the original CREATE has its own proof that it cannot run');
 const {request}=publisher.controls,keyed=[];publisher.controls.request=async input=>{keyed.push(input.transaction.content.data[1].data);return request(input);};
 const attempt=async()=>{f.advance(1000);const fresh=await f.open();try{return await fresh.commit({jobId:JOB});}finally{fresh.close();}};
 publisher.controls.approval=async()=>{throw new Error('TEST the seller stopped');};
 await assert.rejects(attempt(),{code:'commitment_failed'});
 assert.equal(keyed.length,0,'the replacement did not reach the wallet key before the stop');
 const {input:{artifact},supersedes}=saved();
 assert.equal(publisher.captured.length,2,'the second approval stopped before the wallet request');
 assert.deepEqual([artifact.createdAt,supersedes.hash,keyed],[NOW,refused(),[]]);
 publisher.controls.approval=approval;
 assert.equal((await attempt()).status,'committed');
 assert.deepEqual([keyed,saved().input.artifact],[[artifact],artifact]);
 assert.equal((await attempt()).status,'committed');
 assert.equal(keyed.length,1,'one wallet signature for the replacement');
});
// The transport's read-only reconciliation hands the request back to the ordinary start only for a refused CREATE that is dead.
for(const advanceMs of CLOCK_ADVANCES_MS)for(const [state,taken,proven] of [['is still free',false,false],['another write took',true,false],['another write took and which the chain proves over',true,true]])test(`transport reconciliation ${proven?'signs the replacement once for':'holds'} a refused commitment CREATE whose nonce ${state}, clock ${advanceMs} ms later`,async t=>{
 const {publisher,use,over,f,accept,agreement}=await refusedCommitment(t);
 if(taken)use(1);
 accept();f.advance(advanceMs);
 const body={jobId:JOB},reconcile=async()=>{
  const fresh=await f.open();
  try{return (await fresh.reconcileTransport({request:commitmentRequest(fresh,core.contentHash(agreement)),body,rawBody:Buffer.from(JSON.stringify(body))})).disposition;}finally{fresh.close();}
 };
 assert.equal(await reconcile(),'indeterminate','it only reads: it does not look for the transaction that used the nonce');
 assert.equal(publisher.captured.length,1);
 if(proven)await over();
 // An active read, as the seller's next write makes one, shows whether the refused CREATE is released.
 const read=await publisher.open().readRetained({logicalAddress:core.finalityCommitmentAddress(JOB),artifactKind:'FinalityCommitmentRecord'},{resend:true,authorizeResend:()=>true});
 assert.equal(isDeadRefusedCreate(read),proven);
 assert.equal(await reconcile(),proven?'present':'indeterminate');
 assert.equal(publisher.captured.length,proven?2:1);
});
// Check the publisher directly with two signed records in the same scope and distinct provisional times.
test('a proven unsigned intent accepts a new commitment time in the same publication scope', async () => {
  let now = NOW;
  const publisher = await anchorFixture({ now: () => now }), anchor = publisher.open();
  await publisher.publish(anchor, JOB);
  const query = { logicalAddress: core.finalityCommitmentAddress(JOB), artifactKind: 'FinalityCommitmentRecord' };
  assert.equal(isProvenUnsignedAbsence(await anchor.readRetained(query)), true);
  now += 1_000;
  await publisher.publish(anchor, JOB);
  assert.equal(publisher.captured.length, 2);
  const [first, second] = publisher.captured.map(({ transaction }) => transaction.content.data[1].data);
  assert.equal(first.createdAt, NOW);
  assert.equal(second.createdAt, now);
  assert.notDeepEqual(first.signature, second.signature);
  assert.deepEqual([...publisher.journal.rows.values()][0].input.artifact, second);
});

// The agent keeps its signed bytes when its clock advances between approvals.
test('an advancing-clock retry reuses the signed commitment for a proven-unsigned intent',async t=>{
 let publisherTime=NOW;const publisher=await anchorFixture({now:()=>publisherTime}),f=await commitmentFixture(t,{publisher:publisher.open()}),{agent}=await f.prepare();
 let failure;try{await agent.commit({jobId:JOB});}catch(error){failure=error;}
 assert.equal(failure?.code,'commitment_failed');assert.equal(publisher.journal.rows.size,1);assert.equal(publisher.captured.length,1);
 assert.equal([...publisher.journal.rows.values()][0].stage,'unsigned','the wallet refusal retained an unsigned intent');
 agent.close();f.advance(1000);publisherTime+=1000;
 publisher.source.binding=async()=>({disposition:'included'});publisher.source.observeBinding=async()=>publisher.source.transportBinding;
 publisher.controls.request=async request=>{const signed=structuredClone(request.transaction);signed.hash=core.sha256Hex(JSON.stringify(signed.content));signed.signature={type:'ed25519',data:'0x'+seller.signBytes(Buffer.from(signed.hash)).toString('hex')};const backend=readbackFixture({signedTransaction:signed,observedAt:NOW});Object.assign(publisher.controls.reader,backend.adapter);await publisher.sourceJournal.put('TEST accepted',{stage:'observed',hash:signed.hash,signedTransaction:signed});return{success:true,data:{hash:signed.hash,writeProof:{disposition:'included'}}};};
 const fresh=await f.open();
 await assert.rejects(fresh.commit({jobId:JOB}),error=>error.code==='commitment_failed');
 assert.equal(publisher.captured.length,2,'the proven-unsigned retry asks the wallet once more');
 assert.notEqual([...publisher.journal.rows.values()][0].stage,'unsigned');
 const [first,second]=publisher.captured.map(({transaction})=>transaction.content.data[1].data);
 assert.deepEqual(second,first);
});
async function fixtureProfile(t,inspect=false){
 const create=inspect?(await (await import('./helpers/private-module.mjs')).privateModule(new URL('../src/dacs/seller-agent.mjs',import.meta.url),[],source=>source.replace('  return api;','  return {...api,TESTsessions:sessions};'))).createSellerAgent:createSellerAgent;
 const listing=fixtureListing(seller,{now:NOW}),bundle=fixtureIdentityBundle(buyer,NOW),input=agreementInput({jobId:JOB,listing,buyerBundle:bundle,generatedAt:NOW}),plan=core.createFixedPriceAgreementSigningPlan(core.deriveFixedPriceAgreement(input)),contribution=await core.createFixedPriceAgreementSignatureContribution(plan,'buyer',{party:buyer.claim,algorithm:'ed25519',sign:buyer.signBytes});const material={proposalVersion:'1',plan,buyerContribution:contribution},proposal={...material,proposalHash:core.sha256Hex(core.canonicalize(material))},transportIdentity={jobId:JOB,planHash:plan.planHash,agreementHash:plan.agreementHash,buyer:buyer.claim,seller:seller.claim,proposalHash:proposal.proposalHash};
 const anchors=localAnchor({now:()=>NOW}),agent=await create({...agentSigning({claim:seller.claim,sign:seller.signBytes}),listing,anchors,simulatedFixture:true,now:()=>NOW});t.after(()=>agent.close());const response=await agent.receiveProposal({proposal,transportIdentity,buyerIdentityBundle:bundle});assert.equal(response.disposition,'complete');const agreement=await core.finalizeFixedPriceAgreementContributions(plan,[contribution,response.contribution],contributionVerifier),address=core.fixedPriceAgreementLogicalAddress(JOB);await anchors.write({logicalAddress:address,artifact:agreement,writer:buyer.claim,writerSignature:signAnchorWrite(buyer.signBytes,address,core.contentHash(agreement))});return{agent,anchors};
}
test('memory fixture commitment rechecks its authoritative anchor on every repeat',async t=>{
 const f=await fixtureProfile(t);assert.equal((await f.agent.commit({jobId:JOB})).status,'committed');const writes=f.anchors.writes.length;f.anchors.controls.read=(row,address)=>address===core.finalityCommitmentAddress(JOB)?{status:'absent'}:row;await assert.rejects(f.agent.commit({jobId:JOB}));assert.equal(f.anchors.writes.length,writes);
});
for(const read of[null,{status:'indeterminate',reason:'TEST read timeout'},{status:'rejected',reason:'TEST invalid receipt'},{status:'absent'}])test(`fixture Agreement read classifies ${read?.status??'missing'} before commitment`,async t=>{
 const f=await fixtureProfile(t);f.anchors.controls.read=()=>read;await assert.rejects(f.agent.commit({jobId:JOB}),e=>e.code===(read?.status==='absent'?'agreement_not_anchored':read?.status==='rejected'?'agreement_anchor_invalid':'substrate_unavailable'));
});

test('the seller agent itself reaches the read of an unsigned CREATE, which accepts only a proven absence',async t=>{
 const {privateModule}=await import('./helpers/private-module.mjs');
 const {createSellerAgent:create}=await privateModule(new URL('../src/dacs/seller-agent.mjs',import.meta.url),[],source=>source.replace('  return api;','  return {...api,TESTunsignedCreate:unsignedCreate};'));
 const f=await commitmentFixture(t),query={logicalAddress:core.finalityCommitmentAddress(JOB),artifactKind:'FinalityCommitmentRecord'};
 const proof=provenUnsignedAbsence('TEST no seller-signed intent'),answers=[[proof,true],[{status:'absent'},false],[{status:'indeterminate',reason:'TEST read timeout'},false]];
 for(const withProof of[true,false])for(const [answer,expected] of answers){
  const asked=[],read=async(...args)=>{asked.push(args);return answer;};
  const {unsignedProof,...plain}=f.native;assert.equal(unsignedProof,undefined);
  const agent=await create({...f.config,...f.signing,closedBootstrapGate:()=>null,nativeArtifactAnchor:{...plain,readRetained:read,...(withProof?{unsignedProof:read}:{})}});
  try{assert.equal(await agent.TESTunsignedCreate(query.logicalAddress,query.artifactKind),expected);}finally{agent.close();}
  assert.deepEqual(asked.map(([asks])=>asks),[withProof?query:{...query,fresh:true,proofOfNoIntent:true}]);
 }
});

test('commitment wrapper keeps the actual provider failure chain',async t=>{
 const f=await commitmentFixture(t),cause=Object.assign(new Error('TEST wallet connection refused'),{code:'ECONNREFUSED'});f.native.publish=async()=>{throw cause;};const {agent}=await f.prepare();await assert.rejects(agent.commit({jobId:JOB}),error=>error.code==='commitment_failed'&&error.cause?.cause===cause);
});

test('valid native receipts may omit the optional nonce and still replay',async t=>{
 const f=await commitmentFixture(t),read=f.native.readRetained;f.native.readRetained=async input=>{const out=await read(input);if(out.receipt)delete out.receipt.nonce;return out;};const {agent}=await f.prepare();await agent.commit({jobId:JOB});assert.equal((await agent.commit({jobId:JOB})).status,'committed');
});
for(const changed of['proof','time','phase'])test(`retained native checkpoint ${changed} is reauthenticated before cached success`,async t=>{
 const f=await commitmentFixture(t),{agent}=await f.prepare();await agent.commit({jobId:JOB});agent.close();const {createSellerDurableState}=await import('../src/dacs/seller-durable-state.mjs');const {listingPin}=await import('../src/dacs/purchase-protocol.mjs');const state=await createSellerDurableState({dir:f.dir,integritySigner:f.config.signer,listingPin:listingPin(f.listing)});
 try{await state.withJob(JOB,session=>{if(changed==='proof')session.commitment.anchorReceipt.evidence.value='TEST-broken-proof';else if(changed==='time')session.commitment.committedAt++;else session.phaseResults[1].invokedAt++;state.saveSession(session);});}finally{state.close();}
 const fresh=await f.open();await assert.rejects(fresh.commit({jobId:JOB}),e=>['commitment_changed','seller_phase_conflict'].includes(e.code));assert.equal(f.local.writes.length,1);
});

for(const stage of ['delivered','copies-exchanged'])for(const failing of [false,true])test(`fixture commitment readback preserves ${stage} on ${failing?'failure':'success'}`,async t=>{
 const f=await fixtureProfile(t,true),agent=f.agent;await agent.commit({jobId:JOB});agent.TESTsessions.get(JOB).stage=stage;
 if(failing){f.anchors.controls.read=()=>({status:'indeterminate'});await assert.rejects(agent.commit({jobId:JOB}),e=>e.code==='substrate_unavailable');}else assert.equal((await agent.commit({jobId:JOB})).status,'committed');
 assert.equal(agent.stageOf(JOB),stage);
});

test('read-only commitment authentication with no retained CREATE never signs or publishes',async t=>{
 const f=await commitmentFixture(t),{agent}=await f.prepare();let signs=0;
 f.config.signer.sign=()=>{signs++;throw new Error('TEST read-only signer called');};
 await assert.rejects(agent.readCommitment({jobId:JOB}),error=>error.code==='commitment_readback_required');
 assert.equal(f.local.writes.length,0);assert.equal(signs,0);
});

function commitmentRequest(agent,agreementHash,jobId=JOB){return{method:'POST',path:'/dacs/v1/commitments',jobId,seller:seller.claim,buyer:buyer.claim,listingPin:agent.listingPin,agreementHash,bodyHash:core.sha256Hex(JSON.stringify({jobId}))};}

test('uncertain commitment with proven unsigned absence runs the authenticated request once',async t=>{
 const f=await commitmentFixture(t),{agent}=await f.prepare(),read=f.native.readRetained;
 f.native.readRetained=async input=>{const out=await read(input);return out.status==='absent'?provenUnsignedAbsence('TEST no seller-signed intent'):out;};
 const request=commitmentRequest(agent,core.contentHash(f.controls.agreement.artifact)),rawBody=Buffer.from(JSON.stringify({jobId:JOB}));
 const answer=await agent.reconcileTransport({request,body:{jobId:JOB},rawBody});
 assert.equal(answer.disposition,'present');assert.equal(answer.value.status,'committed');assert.equal(f.local.writes.length,1);
});

for(const name of ['TimeoutError','Error'])test(`native commitment recovery retains the ${name} cause under its claim`,async t=>{
 const f=await commitmentFixture(t),{agent}=await f.prepare(),cause=Object.assign(new Error('TEST Agreement reader failed'),{name});
 let claimed=false,settled=false;
 f.controls.read=()=>{assert.equal(claimed,true,'claim precedes the native reader');throw cause;};
 const request=commitmentRequest(agent,core.contentHash(f.controls.agreement.artifact)),body={jobId:JOB},rawBody=Buffer.from(JSON.stringify(body));
 const out=await agent.reconcileTransport({request,body,rawBody,readOnly:true,transport:{claim(){claimed=true;},settle(){settled=true;}}});
 assert.equal(out.disposition,'indeterminate');assert.equal(out.reason,'substrate_unavailable');assert.equal(out.causeCode,name==='TimeoutError'?'timeout':'reader');
 assert.equal(out.cause.cause,cause);assert.equal(settled,false);assert.equal(f.local.writes.length,0);
});

test('read-only commitment recovery with proven unsigned absence holds and never signs or publishes',async t=>{
 const f=await commitmentFixture(t),{agent}=await f.prepare(),read=f.native.readRetained,publish=f.native.publish;let signs=0,publishes=0;
 f.native.readRetained=async input=>{const out=await read(input);return out.status==='absent'?provenUnsignedAbsence('TEST no seller-signed intent'):out;};
 f.native.publish=async(...args)=>{publishes++;return publish(...args);};
 f.config.signer.sign=()=>{signs++;throw new Error('TEST read-only signer called');};
 const request=commitmentRequest(agent,core.contentHash(f.controls.agreement.artifact)),body={jobId:JOB},rawBody=Buffer.from(JSON.stringify(body));
 const answer=await agent.reconcileTransport({request,body,rawBody,readOnly:true});
 assert.equal(answer.disposition,'indeterminate');assert.equal(answer.reason,'commitment_failed');
 assert.equal(f.local.writes.length,0);assert.equal(publishes,0);assert.equal(signs,0);
});

test('an uncertain signature commitment without an Agreement never takes the ordinary path',async t=>{
 const f=await commitmentFixture(t,{early:true}),{agent}=await f.prepare(),read=f.native.readRetained;
 f.native.readRetained=async input=>{const out=await read(input);return out.status==='absent'?provenUnsignedAbsence('TEST no seller-signed intent'):out;};
 const request={...commitmentRequest(agent,core.contentHash(f.controls.agreement.artifact)),path:'/dacs/v1/commitments/signature'},writes=f.local.writes.length;
 const answer=await agent.reconcileTransport({request,body:{jobId:JOB},rawBody:Buffer.from(JSON.stringify({jobId:JOB}))});
 assert.equal(answer.disposition,'indeterminate');
 assert.equal(f.local.writes.length,writes,'a signature request without an Agreement never publishes an ordinary commitment');
});

test('malformed early Agreement is a definite refusal before any effect',async t=>{
 const f=await commitmentFixture(t,{early:true}),{agent}=await f.prepare();let failure;
 try{await agent.commitOnSignature({jobId:JOB,agreement:{},signedProjection:{}});}catch(error){failure=error;}
 assert.equal(failure?.code,'signature_agreement_invalid');assert.equal(failure?.status,422);assert.equal(f.local.writes.length,0);
});

test('native Agreement present without an artifact is a definite refusal before any effect',async t=>{
 const f=await commitmentFixture(t),{agent}=await f.prepare();
 f.controls.read=()=>({disposition:'present',artifact:null,ref:{anchor:{kind:'storage-program',locator:core.fixedPriceAgreementLogicalAddress(JOB)},contentHash:'a'.repeat(64)},native:{source:'TEST-native-agreement',evidenceMode:'TEST-writer-proof',nativeAddress:'TEST-native',txRef:{kind:'demos',txHash:'b'.repeat(64),blockNumber:1}}});
 let failure;try{await agent.commit({jobId:JOB});}catch(error){failure=error;}
 assert.equal(failure?.code,'agreement_anchor_invalid');assert.equal(failure?.status,422);assert.equal(f.local.writes.length,0);
});

test('fixture commitment replay accepts a fresh observation time without rewriting retained bytes',async t=>{
 const f=await fixtureProfile(t,true),agent=f.agent;assert.equal((await agent.commit({jobId:JOB})).status,'committed');
 const kept=structuredClone(agent.TESTsessions.get(JOB)),writes=f.anchors.writes.length;
 f.anchors.controls.read=row=>row.status==='present'?{...row,receipt:{...row.receipt,observedAt:NOW+1000}}:row;
 assert.equal((await agent.commit({jobId:JOB})).status,'committed');
 assert.deepEqual(agent.TESTsessions.get(JOB).commitment,kept.commitment);
 assert.deepEqual(agent.TESTsessions.get(JOB).phaseResults,kept.phaseResults);
 assert.equal(f.anchors.writes.length,writes);
});

test('fixture read-only commitment without a retained CREATE has zero effects',async t=>{
 const f=await fixtureProfile(t),writes=f.anchors.writes.length;
 await assert.rejects(f.agent.readCommitment({jobId:JOB}),{code:'commitment_readback_required'});
 assert.equal(f.anchors.writes.length,writes);
});

// The next order's commitment block must be at least as recent as that order's timestamp.
function nextEarlyOrder(f, agent) {
  f.local.controls.timestamp = f.config.now();
  return secondEarlyRequest(f, agent);
}

const earlyInput = agreement => ({ jobId: JOB, agreement, signedProjection: projection(agreement) });
const unsignedCommitment = () => provenUnsignedAbsence('no commitment CREATE intent');

for (const restart of [false, true]) test(`an unsigned margin refusal frees the buyer's next early commitment (restart ${restart})`, async t => {
  const f = await commitmentFixture(t, { early: true }), { agent, agreement } = await f.prepare();
  const read = f.native.readRetained;
  f.native.readRetained = async () => {
    f.advance(agreement.terms.deadline - NOW - 60_000);
    return unsignedCommitment();
  };
  await assert.rejects(agent.commitOnSignature(earlyInput(agreement)), { code: 'agreement_deadline_passed' });
  assert.equal(agent.retainsCommitmentWork(JOB), false);
  assert.equal(f.local.writes.length, 0);
  f.native.readRetained = read;
  if (restart) agent.close();
  const current = restart ? await f.open() : agent;
  assert.equal(current.retainsCommitmentWork(JOB), false);
  const next = await nextEarlyOrder(f, current);
  assert.equal((await current.commitOnSignature(next)).status, 'commitment-held');
  assert.equal(f.local.writes.length, 1);
});

for (const proof of ['unsigned', 'copy', 'unreadable']) test(`a margin refusal inside publication needs a fresh unsigned proof (${proof})`, async t => {
  const f = await commitmentFixture(t, { early: true }), { agent, agreement } = await f.prepare();
  const { readRetained, publish } = f.native;
  let entered = false;
  f.native.readRetained = async () => {
    if (!entered || proof === 'unsigned') return unsignedCommitment();
    if (proof === 'copy') return structuredClone(unsignedCommitment());
    throw new Error('TEST read unavailable');
  };
  f.native.publish = async input => {
    entered = true;
    f.advance(agreement.terms.deadline - NOW - 60_000);
    input.authorizeSigning();
    assert.fail('the margin excludes this signature');
  };
  await assert.rejects(agent.commitOnSignature(earlyInput(agreement)), { code: 'agreement_deadline_passed' });
  assert.equal(entered, true);
  agent.close();
  Object.assign(f.native, { readRetained, publish });
  const current = await f.open(), next = await nextEarlyOrder(f, current);
  assert.equal(current.retainsCommitmentWork(JOB), proof !== 'unsigned');
  if (proof === 'unsigned') assert.equal((await current.commitOnSignature(next)).status, 'commitment-held');
  else await assert.rejects(current.commitOnSignature(next), { code: 'seller_signature_buyer_unresolved' });
});

test('a stop during the unsigned session save keeps the buyer reservation until proof is read again', async t => {
  let stop = false;
  const wallet = { ...seller, signBytes(bytes) {
    if (stop && Buffer.from(bytes).toString().includes('"kind":"session"')) throw new Error('TEST stop during session save');
    return seller.signBytes(bytes);
  } };
  const f = await commitmentFixture(t, { early: true, seller: wallet }), { agent, agreement } = await f.prepare();
  const read = f.native.readRetained;
  f.native.readRetained = async () => {
    f.advance(agreement.terms.deadline - NOW - 60_000);
    stop = true;
    return unsignedCommitment();
  };
  await assert.rejects(agent.commitOnSignature(earlyInput(agreement)), /TEST stop during session save/);
  stop = false;
  agent.close();
  const current = await f.open(), next = await nextEarlyOrder(f, current);
  assert.equal(current.retainsCommitmentWork(JOB), true);
  await assert.rejects(current.commitOnSignature(next), { code: 'seller_signature_buyer_unresolved' });
  f.native.readRetained = async () => unsignedCommitment();
  await assert.rejects(current.commitOnSignature(earlyInput(agreement)), { code: 'agreement_deadline_passed' });
  assert.equal(current.retainsCommitmentWork(JOB), false);
  f.native.readRetained = read;
  assert.equal((await current.commitOnSignature(next)).status, 'commitment-held');
});

for (const early of [false, true]) for (const proof of ['proven over', 'used by another write', 'refused', 'unknown']) {
  test(`${early ? 'early' : 'ordinary'} commitment at the margin with ${proof} as the nonce readback`, async t => {
    const { publisher, use, over, f, resends, agreement } = await refusedCommitment(t, early);
    const dead = proof === 'proven over';
    if (dead) await over();
    if (proof === 'used by another write') use(1);
    if (proof === 'unknown') publisher.controls.nonce = 1;
    const { deadline } = agreement.terms;
    f.advance(deadline - NOW - 59_999);
    const agent = await f.open();
    const retry = early ? agent.commitOnSignature(earlyInput(agreement)) : agent.commit({ jobId: JOB });
    await assert.rejects(retry, { code: dead ? 'agreement_deadline_passed' : 'commitment_failed' });
    assert.equal(agent.retainsCommitmentWork(JOB), !dead);
    assert.equal(publisher.captured.length, 1);
    assert.deepEqual(resends, []);
    agent.close();

    const current = await f.open({ nativeArtifactAnchor: f.native });
    assert.equal(current.retainsCommitmentWork(JOB), !dead);
    // The refused commitment step stored no answer.
    const reader = commitmentStep => createAbandonedPurchaseState({
      admissionRecord: () => ({ state: 'settled', admittedAt: NOW }), operationState: ({ path }) => path.startsWith('/dacs/v1/commitments') ? commitmentStep : 'completed',
      retainsCommitmentWork: current.retainsCommitmentWork, holdsPayment: () => false, retainsOrder: job => current.stageOf(job) !== null,
      agreementDeadline: () => deadline, now: () => Math.max(deadline, NOW + ABANDONED_PURCHASE_MS),
    });
    assert.equal(reader('ended')({ jobId: JOB }), dead ? 'aborted-by-self' : null);
    assert.equal(reader('completed')({ jobId: JOB }), null, 'an answered commitment needs its saved proof');
    if (early) {
      const next = await nextEarlyOrder(f, current);
      if (dead) assert.equal((await current.commitOnSignature(next)).status, 'commitment-held');
      else await assert.rejects(current.commitOnSignature(next), { code: 'seller_signature_buyer_unresolved' });
      assert.equal(f.local.writes.length, dead ? 1 : 0);
    }
  });
}

test('a lost commitment answer with a finalized block after the deadline keeps the order unpaid', async t => {
  const f = await commitmentFixture(t), { agent, agreement } = await f.prepare();
  const late = agreement.terms.deadline + 1000;
  f.local.controls.timestamp = late;
  f.local.controls.failAfterWrite = core.finalityCommitmentAddress(JOB);
  await assert.rejects(agent.commit({ jobId: JOB }), { code: 'commitment_failed' });
  assert.equal(f.local.writes.length, 1);
  agent.close();
  f.advance(late - NOW);
  const reopened = await f.open();
  await assert.rejects(reopened.commit({ jobId: JOB }), error => error.code === 'commitment_failed'
    && error.cause?.message === 'finalized receipt timestamp fails authoritative agreement/Listing checks');
  assert.equal(reopened.retainsCommitmentWork(JOB), true);
  assert.ok(!reopened.durableSessionOf(JOB).commitment);
  assert.equal(f.local.writes.length, 1);
});
