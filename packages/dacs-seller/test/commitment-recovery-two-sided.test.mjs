import { sourceBinding, T0 } from './helpers/d5-policy-fixtures.mjs';
import { nativePaymentContent, signedTransaction } from '../../../test/helpers/node-transaction-answer.mjs';
import { agreementExclusion } from '../src/devnet-demo/agreement-exclusion.mjs';
import test from'node:test';
import assert from'node:assert/strict';
import * as core from'@kynesyslabs/dacs';
import { bindCommitmentWindow } from '../src/devnet-demo/commitment-window.mjs';
import { createAbandonedPurchaseState, ABANDONED_PURCHASE_MS } from '../src/dacs/abandoned-purchase.mjs';
import {finalizedCommitmentReader} from './helpers/finalized-commitment-reader.mjs';
import {provableEnds}from'./helpers/transport-tries.mjs';
import {INACTIVE_FORK_NETWORK_INFO}from'./helpers/network-info.mjs';
import {readbackFixture}from'./helpers/sr2-readback-fixture.mjs';
import {seller,buyer,JOB,NOW}from'./helpers/protocol-fixture.mjs';
import {localAnchor,signAnchorWrite}from'./helpers/local-anchor-fixture.mjs';
import {contributionVerifier,agreementInput}from'../src/dacs/purchase-protocol.mjs';
import {agreementCreateProjection as projection}from'./helpers/agreement-create-projection.mjs';
import {fixtureListing,fixtureIdentityBundle}from'./fixtures/listings.mjs';
import { loadRecoveryStart, RECOVERY_PROFILE } from './helpers/seller-recovery-profile.mjs';
import { PUBLIC_PROFILE } from './helpers/wire-authority-fixture.mjs';

await loadRecoveryStart();
const { scriptedChain } = await import('./helpers/asked-line-world.mjs');
const { commitmentFixture: createCommitmentFixture } = await import('./helpers/commitment-fixture.mjs');
const { agentSigning } = await import('./helpers/agent-signing.mjs');
const { anchorFixture } = await import('./helpers/anchor-isolated-fixture.mjs');
const { createSellerAgent } = await import('../src/dacs/seller-agent.mjs');
const { isDeadRefusedCreate, isProvenUnsignedAbsence, provenUnsignedAbsence } = await import('../src/dacs/native-dem-delivery-consumer.mjs');
const commitmentFixture = (t, options) => createCommitmentFixture(t, { recoveryProfile: RECOVERY_PROFILE, ...options });

const JOB2='01J8N4YV7YVYQ4DB7M8T4C7W0B';
async function secondEarlyRequest(f,agent){
 const request=await f.proposal(agent,JOB2),response=await agent.receiveProposal(request);
 assert.equal(response.disposition,'complete',response.reason);
 const agreement=await core.finalizeFixedPriceAgreementContributions(request.proposal.plan,[request.proposal.buyerContribution,response.contribution],contributionVerifier);
 return{jobId:JOB2,agreement,signedProjection:projection(agreement)};
}
// DACS-3 §8.5.2: the pre-anchor notAfter check uses the current clock. A retry
// that signed no CREATE is a new publication and cannot inherit a provisional
// time from an attempt made while the Listing was still live.
test('a retry that signed no commitment CREATE cannot publish after the Listing expired',async t=>{
 const f=await commitmentFixture(t,{notAfter:NOW+30*60_000}),{agent,agreement}=await f.prepare(),absent=f.native.readRetained,publish=f.native.publish;
 f.native.readRetained=async input=>{const out=await absent(input);return out.status==='absent'?provenUnsignedAbsence('TEST no seller-signed intent'):out;};
 f.native.publish=async()=>{throw new Error('TEST wallet refused');};
 await assert.rejects(agent.commit({jobId:JOB}),e=>e.code==='commitment_failed');assert.equal(f.local.writes.length,0);agent.close();
 f.native.publish=publish;f.advance(f.listing.validity.notAfter-NOW+1);
 assert.ok(f.config.now()>f.listing.validity.notAfter&&f.config.now()<agreement.terms.deadline-60_000);
 const fresh=await f.open();
 await assert.rejects(fresh.commit({jobId:JOB}),e=>e.code==='commitment_failed'&&e.message==='commitment_failed'&&/provisional time checks/.test(e.cause?.message));
 assert.equal(f.local.writes.length,0,'a commitment CREATE is never requested after the Listing expired');
});
// A commitment CREATE the node refused: held while its nonce is free and when another write of the seller took it, and signed once more
// through the seller's check when the chain proves that it can never run (the real publisher, over the injected source).
const refusedCommitment=async (t,early=false,order={})=>{
 let now=()=>NOW;
 const publisher=await anchorFixture({now:()=>now(),signRpc:async()=> 'TEST rpc authentication'}),f=await commitmentFixture(t,{early,...order,publisher:publisher.open()});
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
 const {use,over}=provableEnds(publisher);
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
async function fixtureProfile(t,inspect=false){
 const create=inspect?(await (await import('./helpers/private-module.mjs')).privateModule(new URL('../src/dacs/seller-agent.mjs',import.meta.url),[],source=>source.replace('  return api;','  return {...api,TESTsessions:sessions};'))).createSellerAgent:createSellerAgent;
 const listing=fixtureListing(seller,{now:NOW}),bundle=fixtureIdentityBundle(buyer,NOW),input=agreementInput({jobId:JOB,listing,buyerBundle:bundle,generatedAt:NOW}),plan=core.createFixedPriceAgreementSigningPlan(core.deriveFixedPriceAgreement(input)),contribution=await core.createFixedPriceAgreementSignatureContribution(plan,'buyer',{party:buyer.claim,algorithm:'ed25519',sign:buyer.signBytes});const material={proposalVersion:'1',plan,buyerContribution:contribution},proposal={...material,proposalHash:core.sha256Hex(core.canonicalize(material))},transportIdentity={jobId:JOB,planHash:plan.planHash,agreementHash:plan.agreementHash,buyer:buyer.claim,seller:seller.claim,proposalHash:proposal.proposalHash};
 const anchors=localAnchor({now:()=>NOW}),agent=await create({...agentSigning({claim:seller.claim,sign:seller.signBytes}),listing,anchors,simulatedFixture:true,now:()=>NOW});t.after(()=>agent.close());const response=await agent.receiveProposal({proposal,transportIdentity,buyerIdentityBundle:bundle});assert.equal(response.disposition,'complete');const agreement=await core.finalizeFixedPriceAgreementContributions(plan,[contribution,response.contribution],contributionVerifier),address=core.fixedPriceAgreementLogicalAddress(JOB);await anchors.write({logicalAddress:address,artifact:agreement,writer:buyer.claim,writerSignature:signAnchorWrite(buyer.signBytes,address,core.contentHash(agreement))});return{agent,anchors};
}

function commitmentRequest(agent,agreementHash,jobId=JOB){return{method:'POST',path:'/dacs/v1/commitments',jobId,seller:seller.claim,buyer:buyer.claim,listingPin:agent.listingPin,agreementHash,bodyHash:core.sha256Hex(JSON.stringify({jobId}))};}

// The next order's commitment block must be at least as recent as that order's timestamp.
function nextEarlyOrder(f, agent) {
  f.local.controls.timestamp = f.config.now();
  return secondEarlyRequest(f, agent);
}

const earlyInput = agreement => ({ jobId: JOB, agreement, signedProjection: projection(agreement) });
const unsignedCommitment = () => provenUnsignedAbsence('no commitment CREATE intent');

test('a stop during the unsigned session save keeps the buyer reservation until proof is read again', async t => {
  let stop = false;
  const wallet = { ...seller, signBytes(bytes) {
    if (stop && Buffer.from(bytes).toString().includes('"kind":"session"')) throw new Error('TEST stop during session save');
    return seller.signBytes(bytes);
  } };
  const f = await commitmentFixture(t, { early: true, seller: wallet }), { agent, agreement } = await f.prepare();
  const read = f.native.readRetained;
  f.native.readRetained = async () => {
    // The passive proof read revisits the same instant.
    f.advance(agreement.terms.deadline - f.config.now() - 60_000);
    stop = true;
    return unsignedCommitment();
  };
  await assert.rejects(agent.commitOnSignature(earlyInput(agreement)), /TEST stop during session save/);
  stop = false;
  agent.close();
  // The new agent can read the holder without arming another stop.
  f.native.readRetained = async () => unsignedCommitment();
  const current = await f.open(), next = await nextEarlyOrder(f, current);
  assert.equal(current.retainsCommitmentWork(JOB), true);
  await assert.rejects(current.commitOnSignature(next), { code: 'seller_signature_buyer_unresolved' });
  assert.equal(stop, false);
  assert.equal(agreement.terms.deadline - f.config.now(), 60_000);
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
    f.advance(deadline - f.config.now() - 59_999);
    assert.equal(deadline - f.config.now(), 59_999);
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



function signedAgreement(agreement, changes = {}) {
  const tx = projection(agreement);
  Object.assign(tx.content, { reference_block: 100 }, changes);
  tx.hash = core.sha256Hex(JSON.stringify(tx.content));
  tx.signature.data = '0x' + buyer.signBytes(Buffer.from(tx.hash)).toString('hex');
  return tx;
}

async function twoJobs(t, agreementAnchor) {
  const f = await commitmentFixture(t, { early: true, realStoreLayout: true });
  if (agreementAnchor) f.config.agreementAnchor = agreementAnchor;
  const chain = scriptedChain({ head: 116 });
  let version = '1.0.0-rc.33', through = 116, checks = 0;
  chain.answer = message => message === 'getNetworkInfo' ? { nodeVersion: { version }, forks: chain.forks, chainId: 1 } : undefined;
  const source = { ...chain.proof.source, async fetchImpl(url, options) {
    const { message, data } = JSON.parse(options.body).params[0];
    if (message === 'getTransactionStatus' && data.hash === first.signedProjection.hash) {
      return Response.json({ result: 404, require_reply: false, extra: { reason: 'not_found' }, response: { state: 'unknown', checkedThroughBlock: through } });
    }
    return chain.proof.source.fetchImpl(url, options);
  } };
  f.native.agreementExclusion = signed => { checks++; return agreementExclusion(source, sourceBinding, signed); };
  const { agent, agreement } = await f.prepare();
  const first = { jobId: JOB, agreement, signedProjection: signedAgreement(agreement) };
  const next = await secondEarlyRequest(f, agent);
  const landed = f.controls.agreement;
  f.controls.agreement = null;
  return { f, agent, first, next, chain, landed, checks: () => checks,
    version: value => { version = value; }, through: value => { through = value; } };
}

const busyPlace = { code: 'seller_signature_buyer_unresolved' };
const closedJob = { code: 'signature_commitment_closed' };

// The wallet captures approval before the request reaches the key. Check both, including their order.
function watchReplacement({publisher,resends,refused}){
 const {request}=publisher.controls,signing=[];
 publisher.controls.request=async input=>{signing.push([publisher.captured.length,input]);return request(input);};
 return {
  held(){
   assert.equal(publisher.captured.length,1);
   assert.deepEqual(signing,[]);
   assert.deepEqual(resends,[]);
  },
  replaced(){
   assert.equal(publisher.captured.length,2,'one new approval for the replacement');
   assert.deepEqual(signing,[[2,publisher.captured[1]]],'one wallet signature under the replacement approval');
   assert.deepEqual(resends,[]);
   assert.equal([...publisher.journal.rows.values()].find(row=>row.input?.artifactKind==='FinalityCommitmentRecord').supersedes.hash,refused());
  },
 };
}
for(const advanceMs of CLOCK_ADVANCES_MS)for(const restarts of [1,2])test(`a used nonce keeps the refused CREATE held through ${restarts} restart(s) at ${advanceMs} ms intervals until proof permits one replacement`,async t=>{
 const fixture=await refusedCommitment(t),{use,over,f,accept}=fixture;
 use(1);accept();
 const wallet=watchReplacement(fixture);
 for(let restart=0;restart<restarts;restart++){
  f.advance(advanceMs);
  const held=await f.open();
  await assert.rejects(held.commit({jobId:JOB}),{code:'commitment_failed'});
  held.close();
  wallet.held();
 }
 await over();
 for(let restart=0;restart<restarts;restart++){f.advance(advanceMs);const fresh=await f.open();assert.equal((await fresh.commit({jobId:JOB})).status,'committed');fresh.close();}
 wallet.replaced();
});
// The transport's read-only reconciliation hands the request back to the ordinary start only for a refused CREATE that is dead.
for(const advanceMs of CLOCK_ADVANCES_MS)for(const nonceTaken of [false,true])test(`transport reconciliation after an active read ${nonceTaken?'waits for proof before replacing a refused CREATE with a used nonce':'holds a refused CREATE with a free nonce'}, clock ${advanceMs} ms later`,async t=>{
 const fixture=await refusedCommitment(t),{publisher,use,over,f,accept,agreement}=fixture;
 if(nonceTaken)use(1);
 accept();f.advance(advanceMs);
 const wallet=nonceTaken&&watchReplacement(fixture);
 const body={jobId:JOB},reconcile=async()=>{
  const fresh=await f.open();
  try{return (await fresh.reconcileTransport({request:commitmentRequest(fresh,core.contentHash(agreement)),body,rawBody:Buffer.from(JSON.stringify(body))})).disposition;}finally{fresh.close();}
 };
 assert.equal(await reconcile(),'indeterminate','it only reads: it does not look for the transaction that used the nonce');
 assert.equal(publisher.captured.length,1);
 const read=()=>publisher.open().readRetained({logicalAddress:core.finalityCommitmentAddress(JOB),artifactKind:'FinalityCommitmentRecord'},{resend:true,authorizeResend:()=>true});
 assert.equal(isDeadRefusedCreate(await read()),false);
 assert.equal(await reconcile(),'indeterminate');
 assert.equal(publisher.captured.length,1);
 if(nonceTaken){
  wallet.held();
  await over();
  assert.equal(isDeadRefusedCreate(await read()),true);
  wallet.held();
  assert.equal(await reconcile(),'present');
  wallet.replaced();
 }
});
// C-1: a wallet refusal leaves an unsigned intent. The retry re-stamps the
// provisional time (the Listing check uses the current clock), so the real
// publisher must replace that proven-unsigned intent instead of refusing the
// new record as an immutable conflict; otherwise a temporary wallet refusal or
// shutdown strands the job forever.
test('an advancing-clock retry replaces a proven-unsigned commitment intent',async t=>{
 let publisherTime=NOW;const publisher=await anchorFixture({now:()=>publisherTime}),f=await commitmentFixture(t,{publisher:publisher.open(),realStoreLayout:true}),{agent}=await f.prepare();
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
});

// The cached branch only replays an anchored commitment. When its readback is refused for a
// reason that says nothing about the commitment, the buyer gets a retryable 503, never a signed
// definite refusal. The fixture agent is a private module copy with its own error class, so
// the replay runs through the real module's agent over the same durable state.
// In tp1-g3-orchestrator mode the seller signs both Vet records. That is an ordinary order: a two-way order needs the buyer's own record.
for (const [vetMode, recoveryProfile] of [['tp1-g3-orchestrator', PUBLIC_PROFILE], ['counterparty', RECOVERY_PROFILE]]) {
  test(`a consumed nonce holds the refused CREATE until proof permits one replacement across retries in ${vetMode} mode`, async t => {
    const fixture = await refusedCommitment(t, false, { vetMode, recoveryProfile }), { use, over, f, accept } = fixture;
    use(1);
    accept();
    const wallet = watchReplacement(fixture);
    const held = await f.open();
    await assert.rejects(held.commit({ jobId: JOB }), { code: 'commitment_failed' });
    held.close();
    wallet.held();
    await over();
    for (let attempt = 0; attempt < 2; attempt++) {
      const current = await f.open();
      assert.equal((await current.commit({ jobId: JOB })).status, 'committed');
      current.close();
      wallet.replaced();
    }
  });
}

test('a two-way order whose seller record the seller signed itself gets no Agreement signature', async t => {
  const f = await commitmentFixture(t, { vetMode: 'tp1-g3-orchestrator' }), agent = await f.open(), request = await f.proposal(agent);
  f.signed.length = 0;
  const answer = await agent.receiveProposal(request);
  assert.deepEqual([answer.disposition, answer.reason], ['indeterminate', 'VET_RECORD_UNVERIFIED: both Vet checks have not passed']);
  assert.equal(answer.contribution, undefined);
  assert.equal(f.signed.some(text => /^dacs-[a-z-]*agreement:v1:/.test(text)), false);
});

test('configured pending Agreement read needs both a complete miss and separate exclusion proof', async t => {
  const { startCliFixtureNode, sessionCapabilityInputs } = await import('./helpers/cli-fixture-node.mjs');
  const { buildSessionCapabilities } = await import('../src/cli/testnet-capabilities.mjs');
  const fixture = startCliFixtureNode(t);
  const { inputs } = await sessionCapabilityInputs(t, fixture);
  const { agreementAnchor } = await buildSessionCapabilities(inputs);
  const { f, agent: current, first, next, chain, checks } = await twoJobs(t, agreementAnchor);
  assert.equal((await current.commitOnSignature(first)).status, 'commitment-held');
  // A readable foreign program at the projected address is not the buyer's CREATE.
  // The name search must also complete before we can ask for exclusion.
  const programName = core.logicalToStorageProgramName(core.fixedPriceAgreementLogicalAddress(JOB));
  const native = { success: true, storageAddress: first.signedProjection.content.to, owner: seller.address, programName };
  const state = { rows: null };
  fixture.node.serveRecord({ native, state, tx: {}, block: {} });
  await assert.rejects(current.commitOnSignature(next), busyPlace);
  assert.equal(checks(), 0);
  state.rows = [];
  await assert.rejects(current.commit({ jobId: JOB }), { code: 'substrate_unavailable' });
  assert.equal(checks(), 0, 'ordinary commit still uses the ordinary reader');
  chain.head = 115;
  const before = fixture.node.servedReads.length;
  await assert.rejects(current.commitOnSignature(next), busyPlace);
  assert.ok(fixture.node.servedReads.length >= before + 2);
  assert.equal(checks(), 1);
  assert.equal(current.durableSessionOf(JOB).signatureCommitmentClosed, undefined);
  assert.equal(f.local.writes.length, 1);
  chain.head = 116;
  assert.equal((await current.commitOnSignature(next)).status, 'commitment-held');
  assert.equal(checks(), 2);
  assert.deepEqual(current.durableSessionOf(JOB).signatureCommitmentClosed, {
    kind: 'room-10', hash: first.signedProjection.hash, blockNumber: 116, blockHash: chain.blockHash(116), checkedThroughBlock: 116,
  });
  assert.equal(f.local.writes.length, 2);
});

test('a complete room-10 proof closes the old job once across restarts', async t => {
  const w = await twoJobs(t), { f, agent, first, next, chain } = w;
  assert.equal((await agent.commitOnSignature(first)).status, 'commitment-held');
  chain.head = 115;
  await assert.rejects(agent.commitOnSignature(next), busyPlace);
  chain.head = 116;
  w.through(115);
  await assert.rejects(agent.commitOnSignature(next), busyPlace);
  w.through(116);
  w.version('unknown');
  await assert.rejects(agent.commitOnSignature(next), busyPlace);
  w.version('0.9.8');
  await assert.rejects(agent.commitOnSignature(next), busyPlace);
  w.version('1.0.0-rc.33');
  const expected = { kind: 'room-10', hash: first.signedProjection.hash, blockNumber: 116, blockHash: chain.blockHash(116), checkedThroughBlock: 116 };
  const sign = f.config.signer.sign;
  let cut = true;
  f.config.signer.sign = bytes => {
    if (cut && String(bytes).includes('signatureCommitmentClosed')) { cut = false; throw new Error('TEST stop before save'); }
    return sign(bytes);
  };
  await assert.rejects(agent.commitOnSignature(next), busyPlace);
  assert.equal(cut, false);
  assert.equal(agent.durableSessionOf(JOB).signatureCommitmentClosed, undefined);
  agent.close();
  const fresh = await f.open();
  assert.equal((await fresh.commitOnSignature(next)).status, 'commitment-held');
  assert.deepEqual(fresh.durableSessionOf(JOB).signatureCommitmentClosed, expected);
  fresh.close();
  const reopened = await f.open(), count = w.checks();
  f.controls.agreement = w.landed;
  await assert.rejects(reopened.commit({ jobId: JOB }), closedJob);
  await assert.rejects(reopened.commitOnSignature(first), closedJob);
  assert.equal((await reopened.commitOnSignature(next)).status, 'commitment-held');
  assert.equal(w.checks(), count);
  assert.equal(f.local.writes.length, 2);
  assert.equal(f.signed.filter(text => text.startsWith(core.FINALITY_COMMITMENT_SEPARATOR)).length, 2);
});

test('a used number keeps the place while the window is open, and frees it once the window proof holds', async t => {
  const w = await twoJobs(t), { f, agent, first, next, chain } = w;
  assert.equal((await agent.commitOnSignature(first)).status, 'commitment-held');
  const content = nativePaymentContent({ from: buyer.address, to: seller.address, amount: '1', nonce: 1, timestamp: T0 });
  const other = signedTransaction(content, bytes => '0x' + buyer.signBytes(Buffer.from(bytes)).toString('hex'));
  chain.include(other, 104);
  chain.head = 115;
  w.through(115);
  await assert.rejects(agent.commitOnSignature(next), busyPlace);
  assert.equal(agent.durableSessionOf(JOB).signatureCommitmentClosed, undefined);
  assert.equal(f.local.writes.length, 1);
  chain.head = 116;
  await assert.rejects(agent.commitOnSignature(next), busyPlace);
  assert.equal(agent.durableSessionOf(JOB).signatureCommitmentClosed, undefined);
  w.through(116);
  w.version('0.9.8');
  await assert.rejects(agent.commitOnSignature(next), busyPlace);
  w.version('1.0.0-rc.33');
  assert.equal((await agent.commitOnSignature(next)).status, 'commitment-held');
  assert.deepEqual(agent.durableSessionOf(JOB).signatureCommitmentClosed, {
    kind: 'room-10', hash: first.signedProjection.hash, blockNumber: 116, blockHash: chain.blockHash(116), checkedThroughBlock: 116,
  });
  assert.equal(f.local.writes.length, 2);
});

test('a later job finishes a final pair after an incomplete read without signing for the holder', async t => {
  const { f, agent, first, next, landed, checks } = await twoJobs(t);
  await agent.commitOnSignature(first);
  f.controls.read = async () => { throw new Error('TEST timeout'); };
  await assert.rejects(agent.commitOnSignature(next), busyPlace);
  assert.equal(checks(), 0);
  assert.equal(f.local.writes.length, 1);
  f.controls.read = null;
  f.controls.agreement = landed;
  assert.equal((await agent.commitOnSignature(next)).status, 'commitment-held');
  assert.ok(agent.durableSessionOf(JOB).commitment);
  assert.equal(f.local.writes.length, 2);
});

test('a busy holder keeps its place and the other job can commit ordinarily', async t => {
  const { f, agent, first, next } = await twoJobs(t);
  const entered = Promise.withResolvers(), resume = Promise.withResolvers(), publish = f.native.publish;
  f.native.publish = async input => { entered.resolve(); await resume.promise; return publish(input); };
  const pending = agent.commitOnSignature(first);
  await entered.promise;
  try { await assert.rejects(agent.commitOnSignature(next), busyPlace); }
  finally { resume.resolve(); await pending; }
  const { fixtureRecord } = await import('./helpers/protocol-fixture.mjs');
  f.controls.agreement = fixtureRecord(core.fixedPriceAgreementLogicalAddress(JOB2), next.agreement, buyer);
  assert.equal((await agent.commit({ jobId: JOB2 })).status, 'committed');
  assert.equal(f.local.writes.length, 2);
});

test('only an exact signed buyer CREATE on this network can take the place', async t => {
  const { f, agent, first, next } = await twoJobs(t);
  for (const changes of [{ from: seller.address }, { network: 'another' }, { chainIdentity: 'a'.repeat(64) }]) {
    const signedProjection = signedAgreement(first.agreement, changes);
    await assert.rejects(agent.commitOnSignature({ ...first, signedProjection }), { code: 'signature_agreement_invalid' });
  }
  assert.equal(agent.durableSessionOf(JOB).signatureCommitmentAttempt, undefined);
  assert.equal(f.local.writes.length, 0);
  assert.equal((await agent.commitOnSignature(next)).status, 'commitment-held');
});

test('a different final transaction never frees the place without a complete room-10 window proof', async () => {
  const chain = scriptedChain({ head: 116 });
  const signed = { hash: 'a'.repeat(64), content: { from: buyer.address, nonce: 1, reference_block: 100 } };
  const content = nativePaymentContent({ from: buyer.address, to: seller.address, amount: '1', nonce: 1, timestamp: T0 });
  const other = signedTransaction(content, bytes => '0x' + buyer.signBytes(Buffer.from(bytes)).toString('hex'));
  chain.include(other, 104);
  let version = 'unknown', through = 116, statusReply;
  chain.answer = message => message === 'getNetworkInfo' ? { nodeVersion: { version }, forks: chain.forks, chainId: 1 } : undefined;
  const source = { ...chain.proof.source, async fetchImpl(url, options) {
    const { message, data } = JSON.parse(options.body).params[0];
    if (message === 'getTransactionStatus' && data.hash === signed.hash) {
      return Response.json(statusReply ?? { result: 404, require_reply: false, extra: { reason: 'not_found' }, response: { state: 'unknown', checkedThroughBlock: through } });
    }
    return chain.proof.source.fetchImpl(url, options);
  } };
  chain.forks.referenceBlockRoom10 = { activated: false };
  assert.equal(await agreementExclusion(source, sourceBinding, signed), null);
  version = '1.0.0-rc.33';
  assert.equal(await agreementExclusion(source, sourceBinding, signed), null);
  delete chain.forks.referenceBlockRoom10;
  version = '0.9.8';
  assert.equal(await agreementExclusion(source, sourceBinding, signed), null);
  chain.forks.referenceBlockRoom10 = { activated: true };
  version = 'unknown';
  assert.equal(await agreementExclusion(source, sourceBinding, signed), null);
  version = '0.9.8';
  assert.equal(await agreementExclusion(source, sourceBinding, signed), null);
  version = '1.0.0-rc.33';
  chain.head = 115;
  assert.equal(await agreementExclusion(source, sourceBinding, signed), null);
  chain.head = 116;
  through = 115;
  assert.equal(await agreementExclusion(source, sourceBinding, signed), null);
  through = 116;
  statusReply = { result: 200, require_reply: false, extra: '', response: { state: 'unknown' } };
  assert.equal(await agreementExclusion(source, sourceBinding, signed), null);
  statusReply = { result: 200, require_reply: false, extra: '', response: { state: 'included', blockNumber: 104 } };
  assert.equal(await agreementExclusion(source, sourceBinding, signed), null);
  statusReply = undefined;
  assert.deepEqual(await agreementExclusion(source, sourceBinding, signed), {
    kind: 'room-10', hash: signed.hash, blockNumber: 116, blockHash: chain.blockHash(116), checkedThroughBlock: 116,
  });
});
