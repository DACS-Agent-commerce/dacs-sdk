import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import * as core from '@kynesyslabs/dacs';
import {join}from'node:path';
import {mkdtemp,rm}from'node:fs/promises';
import {tmpdir}from'node:os';
import {proposalAdmissionFixture}from'./proposal-admission-fixture.mjs';
import {seller,buyer,NOW,fixtureRecord}from'./protocol-fixture.mjs';
import {localAnchor,fixtureTxRef,signAnchorWrite,verifyFixtureReceipt,fixtureRef}from'./local-anchor-fixture.mjs';
import {createNativeDemDeliveryCapability}from'../../src/dacs/native-dem-delivery-consumer.mjs';
import {createNativePaymentEvidenceConsumer}from'../../src/dacs/native-payment-evidence-consumer.mjs';
import {createPaymentEvidenceWalletJournal}from'../../src/dacs/payment-evidence-wallet-journal.mjs';
import {contributionVerifier}from'../../src/dacs/purchase-protocol.mjs';
import {createOperatorBuyerAccess}from'../../src/devnet-demo/buyer-access.mjs';
const unreachable=()=>{throw new Error('TEST no payment operation');};
const paymentJournal=(path)=>createPaymentEvidenceWalletJournal({path,signCreate:unreachable,broadcast:unreachable,readAccountNonce:unreachable,readTransactionState:unreachable,readNetworkInfo:unreachable});
const paymentPair=(journal)=>({nativePaymentEvidence:createNativePaymentEvidenceConsumer({rpcUrl:'http://127.0.0.1:1',anchorEvidence:journal.anchorEvidence,fetchImpl:unreachable}),reconcilePaymentEvidence:journal.reconcilePaymentEvidence});
/** The host's payment-evidence pair over one journal opened in `lease.dataDirectory` and registered with the lease, so the host closes it. */
export function paymentEvidenceFor(lease){
 const journal=paymentJournal(join(lease.dataDirectory,'TEST-payment-evidence.sqlite'));lease.register(()=>journal.close());
 return paymentPair(journal);
}
/** The commitment fixture's config without its payment-evidence pair, which a host's factory opens under its lease instead. */
export const withoutPaymentEvidence=(config)=>Object.fromEntries(Object.entries(config).filter(([key])=>key!=='nativePaymentEvidence'&&key!=='reconcilePaymentEvidence'));
// `seller` is the seller's `{ claim, signBytes }` (the protocol fixture's by default), passed on to the proposal admission fixture;
// `publisher`, when given, is the agent's native anchor in place of the local one, and must write as that seller. With
// `deferPaymentEvidence` the config has no payment-evidence pair and no journal is opened: a host's factory opens one with paymentEvidenceFor.
// `notAfter` is passed on as the end of the Listing's window, `schemaUrl` as its deliverable's schema address.
// A recovery profile puts every admitted job in the transport store beside the durable seller state.
export async function commitmentFixture(t,{early=false,publisher=null,publicEndpoint=null,vetMode,seller:sellerWallet=seller,deferPaymentEvidence=false,notAfter,schemaUrl,recoveryProfile}={}){
 let observedAt=NOW;
 const f=await proposalAdmissionFixture(t,{assembled:true,publicEndpoint,vetMode,seller:sellerWallet,notAfter,schemaUrl,realStoreLayout:recoveryProfile!==undefined,profile:recoveryProfile}),local=localAnchor({now:()=>observedAt}),controls={agreement:null,read:null};
 if(!deferPaymentEvidence){
  const walletDir=await mkdtemp(join(tmpdir(),'TEST-commitment-wallet-'));
  const journal=paymentJournal(join(walletDir,'journal.sqlite'));t.after(async()=>{journal.close();await rm(walletDir,{recursive:true,force:true});});
  Object.assign(f.config,paymentPair(journal));
 }
 const native={writer:sellerWallet.claim,source:'TEST-native',readRetained:async({logicalAddress})=>{const row=await local.read(logicalAddress);return row.status==='present'?{...row,receipt:{...row.receipt,nonce:'1'},txRef:fixtureTxRef(row.receipt)}:row;},publish:async({logicalAddress,artifact})=>{if(!local.rows.has(logicalAddress))await local.write({logicalAddress,artifact,writer:sellerWallet.claim,writerSignature:signAnchorWrite(sellerWallet.signBytes,logicalAddress,core.contentHash(artifact))});return native.readRetained({logicalAddress});},verifyReceipt:async({receipt,logicalAddress,artifact})=>verifyFixtureReceipt({receipt,logicalAddress,hash:core.contentHash(artifact),expectedWriter:sellerWallet.claim})};
 f.config.readCommitmentReceipt=Object.assign(async()=>{throw new Error('TEST receipt read unavailable');},{chainIdentity:TP1_APPROVED_IDENTITY_RECORD.chainIdentity});
 f.config.nativeArtifactAnchor=publisher??native;
 f.config.nativeDemDelivery=createNativeDemDeliveryCapability({authority:'TEST-admission',submitAuthorized:unreachable,reconcile:unreachable,read:unreachable,verifyReceipt:unreachable});f.config.commitOnSignature=early;f.config.buyerAccess=createOperatorBuyerAccess({openBuyerAccess:true,buyerForJob:jobId=>f.contexts.has(jobId)?buyer.address:null});
 f.config.agreementAnchor={source:'TEST-native-agreement',readAgreement:async query=>{if(controls.read)return controls.read(query);const row=controls.agreement;if(!row)return{disposition:'absent'};return{disposition:'present',artifact:structuredClone(row.artifact),ref:fixtureRef(query.logicalAddress,core.contentHash(row.artifact)),native:{source:'TEST-native-agreement',evidenceMode:'TEST-writer-proof',nativeAddress:row.receipt.nativeAddress,txRef:fixtureTxRef(row.receipt)}};}};
 const prepare=async({generatedAt}={})=>{observedAt=generatedAt??NOW;const agent=await f.open(),request=await f.proposal(agent,undefined,{generatedAt}),response=await agent.receiveProposal(request);if(response.disposition!=='complete')throw new Error('TEST proposal failed: '+JSON.stringify(response));const agreement=await core.finalizeFixedPriceAgreementContributions(request.proposal.plan,[request.proposal.buyerContribution,response.contribution],contributionVerifier);controls.agreement=fixtureRecord(core.fixedPriceAgreementLogicalAddress(agreement.jobId),agreement,buyer);return{agent,request,agreement};};
 return{...f,local,native,controls,prepare};
}
