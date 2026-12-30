// Genuine fixture profile: real signatures, protocol, receipts and SQLite.
import * as core from '@kynesyslabs/dacs';
import {mkdirSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {seller as sellerKey,buyer as buyerKey,NOW} from './protocol-fixture.mjs';
import {JOBS} from './bilateral-vet-fixture.mjs';
import {fixtureListing,fixtureIdentityBundle} from '../fixtures/listings.mjs';
import {localAnchor,signAnchorWrite} from './local-anchor-fixture.mjs';
import {confirmedTransfer,observeConfirmedNativeTransfer} from './confirmed-native-transfer-fixture.mjs';
import * as protocol from '../../src/dacs/purchase-protocol.mjs';
import {agreementInput,contributionVerifier,listingPin} from '../../src/dacs/purchase-protocol.mjs';
import {integrityRoleOf,readOnlyRoleOf,testEffectBoundary,TEST_BINDING} from './agent-signing.mjs';
import {createSellerDurableState} from '../../src/dacs/seller-durable-state.mjs';
import {createSellerTransportStore,sellerStoreInternals} from '../../src/dacs/seller-transport-auth.mjs';
import {createSellerAgent,buildReport} from '../../src/dacs/seller-agent.mjs';
import {buildStorageProgramCreatePayload,deriveStorageAddress} from '../../src/dacs/wallet-transactions.mjs';
// The buyer's proposal for `jobId` over `listing`, as the request body of `receiveProposal`, with its signing plan and the buyer's contribution.
export async function fixtureProposal(listing,jobId,claims=[]){
 const buyer={...buyerKey,sign:buyerKey.signBytes},buyerIdentityBundle=fixtureIdentityBundle(buyerKey,NOW);
 buyerIdentityBundle.claims.push(...claims.map(ref=>({ref})));
 buyerIdentityBundle.presentation.signatures[0].signature=buyer.sign(Buffer.from('dacs-bundle-presentation:v1:'+core.identityBundleHash(buyerIdentityBundle))).toString('base64url');
 const input=agreementInput({jobId,listing,buyerBundle:buyerIdentityBundle,generatedAt:NOW}),plan=core.createFixedPriceAgreementSigningPlan(core.deriveFixedPriceAgreement(input)),buyerContribution=await core.createFixedPriceAgreementSignatureContribution(plan,'buyer',{party:buyer.claim,algorithm:'ed25519',sign:buyer.sign});
 const material={proposalVersion:'1',plan,buyerContribution},proposal={...material,proposalHash:core.sha256Hex(core.canonicalize(material))};
 return{plan,buyerContribution,body:{proposal,transportIdentity:{jobId,planHash:plan.planHash,agreementHash:plan.agreementHash,buyer:buyer.claim,seller:sellerKey.claim,proposalHash:proposal.proposalHash},buyerIdentityBundle}};
}
// memory: an agent with no durable directory (no job fence, no store), kept open; it cannot be reopened.
// The fixture Listing, signed again over `publicEndpoint` when one is given (the wire discovery document needs an origin).
const listingAt=async publicEndpoint=>{const listing=fixtureListing(sellerKey,{now:NOW});if(publicEndpoint===null)return listing;const draft={...listing};delete draft.signature;draft.seller={...draft.seller,publicEndpoint};return core.signComponentArtifact(draft,core.ARTIFACT_SEPARATORS.Listing,{signer:sellerKey.claim,algorithm:"ed25519",sign:sellerKey.signBytes});};
// reopened: `directory` is a durable directory an earlier process used (its owner removes it) and `anchorRows` the `[address, row]` pairs its
// anchor held. The agent opens over them and negotiates nothing.
// roles: `{ effectSigner, integritySigner }` the agent signs with in place of the fixture seller (its read-only role, unless given, is
// the fixture seller's); stopped: the boundary's stop check.
const transfers = [1, 2, 3].map(nonce => confirmedTransfer({ nonce }));
export const [firstPayment, secondPayment, thirdPayment] = transfers.map(transfer => transfer.txHash);
export function fixtureTransfer(hash) {
 const transfer=transfers.find(row=>row.txHash===hash.replace(/^0x/i,'').toLowerCase());
 if(!transfer)throw new Error('test transfer is not on this node');
 return observeConfirmedNativeTransfer(transfer);
}

export async function agentFixture({paid=false,collision=false,early=false,memory=false,publicEndpoint=null,directory=null,anchorRows=null,roles=null,stopped,realStoreLayout=false}={}){
 const seller={...sellerKey,sign:sellerKey.signBytes},buyer={...buyerKey,sign:buyerKey.signBytes};
 const root=realStoreLayout?(directory===null?mkdtempSync(join(tmpdir(),'TEST-fixture-payment-')):dirname(directory)):null;
 const dir=directory??(root?join(root,'seller'):mkdtempSync(join(tmpdir(),'TEST-fixture-payment-')));
 const transportDir=root?join(root,'transport'):null;
 if(root){mkdirSync(dir,{mode:0o700,recursive:true});mkdirSync(transportDir,{mode:0o700,recursive:true});}
 const transport=transportDir?createSellerTransportStore({path:join(transportDir,'transport.sqlite')}):null;
 const listing=await listingAt(publicEndpoint),pin=listingPin(listing),anchors=localAnchor({now:()=>NOW+2000}),agreements=new Map(),controls={observation:null};

 for(const [address,row] of anchorRows??[])anchors.rows.set(address,row);
 const config={signer:seller,listing,anchors,...(memory?{}:{durableDirectory:dir}),commitOnSignature:early,now:()=>NOW+2000,simulatedFixture:true,observeDemosTransfer:async hash=>controls.observation??await fixtureTransfer(hash)};
 // The agent signs with `config.signer` as it is when the agent opens; its boundary's history lasts as long as the fixture.
 const {effectBoundary,dataDirectory:effectsDirectory}=testEffectBoundary({stopped});
 const signing=()=>({readOnlyAnswerSigner:readOnlyRoleOf(config.signer),...(roles??{effectSigner:config.signer,integritySigner:integrityRoleOf(config.signer)})});
 let agent,store;const create=()=>createSellerAgent({...config,...signing(),effectBoundary});
 const openStore=()=>createSellerDurableState({dir,integritySigner:seller,listingPin:pin});
 const negotiate=async(jobId,{anchor=true,claims=[]}={})=>{
  if(transport){const {transaction,keepPurchaseProfileWithin}=sellerStoreInternals(transport);transaction(()=>keepPurchaseProfileWithin(jobId,TEST_BINDING.profile,NOW));}
  const {plan,buyerContribution,body}=await fixtureProposal(listing,jobId,claims),response=await agent.receiveProposal(body);
  if(response.disposition!=='complete')throw new Error('TEST proposal incomplete: '+JSON.stringify(response));
  const agreement=await core.finalizeFixedPriceAgreementContributions(plan,[buyerContribution,response.contribution],contributionVerifier),address=core.fixedPriceAgreementLogicalAddress(jobId);agreements.set(jobId,agreement);
  if(anchor)await anchors.write({logicalAddress:address,artifact:agreement,writer:buyer.claim,writerSignature:signAnchorWrite(buyer.sign,address,core.contentHash(agreement))});
  const programName=core.logicalToStorageProgramName(address),storageAddress=deriveStorageAddress(buyer.address,programName,1,''),signedProjection=buildStorageProgramCreatePayload({from:buyer.address,storageAddress,programName,logicalAddress:address,signedListing:agreement,nonce:1,timestamp:NOW});signedProjection.content.from_ed25519_address=buyer.address;Object.assign(signedProjection.content.data[1].metadata,{artifactKind:'Agreement',contentHash:core.contentHash(agreement),envelopeHash:core.sha256Hex(core.canonicalize(agreement))});signedProjection.hash=core.sha256Hex(JSON.stringify(signedProjection.content));signedProjection.signature={type:'ed25519',data:'0x'+buyer.sign(Buffer.from(signedProjection.hash)).toString('hex')};
  return{jobId,agreement,signedProjection};
 };
 agent=await create();if(anchorRows===null)for(const jobId of JOBS)await negotiate(jobId);
 if(memory)return{config,agent,effectsDirectory,negotiate,seller,buyer,pin,listing,anchors,agreements,controls,close:()=>{agent.close();transport?.close();rmSync(root??dir,{recursive:true,force:true});}};
 agent.close();store=await openStore();
 if(paid){for(const jobId of JOBS)await store.withJob(jobId,session=>{session.payment={settlementId:'demos:one',txHash:'a'.repeat(64),deliveredAt:NOW};session.stage='delivered';store.saveSession(session);});await store.withJob(JOBS[0],()=>store.bindSettlement('demos:one',JOBS[0],{jobId:JOBS[0],phaseIndex:2}));if(collision)await store.withJob(JOBS[0],()=>store.bindSettlement('demos:one',JOBS[0],{jobId:JOBS[0],phaseIndex:3}));}
 store.close();agent=await create();store=await openStore();
 return{config,effectsDirectory,get agent(){return agent;},createAgent:create,buildReport,get store(){return store;},negotiate,seller,buyer,pin,listing,anchors,agreements,controls,protocol,dir,reopen:async()=>{agent.close();store.close();agent=await create();store=await openStore();return agent;},close:()=>{agent.close();store.close();transport?.close();if(directory===null)rmSync(root??dir,{recursive:true,force:true});}};
}
