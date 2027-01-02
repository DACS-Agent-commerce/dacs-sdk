// Seller-owned purchase projections. Only a trusted fresh observer can establish payment; nothing here writes or signs.
import { contentHash } from '@kynesyslabs/dacs';
import { selectedNodeEndpoint } from '@kynesyslabs/dacs/wire';
import { authorityLabelOf, DEVNET_AGREEMENT_SOURCE, DEVNET_DELIVERY_POLICY, DEVNET_DEMO_ARTIFACT_POLICY, DEVNET_DEMO_ARTIFACT_TYPES, DEVNET_SETTLEMENT_POLICY,
  demosNetworkBindingId } from '@kynesyslabs/dacs-client/node-wallet';
import { addressForClaim } from '../dacs/demos-claims.mjs';
import { deepFreeze } from '../util/plain-values.mjs';

const demOs=(value)=>typeof value==='string'&&/^(0|[1-9][0-9]*)(\.[0-9]{1,9})?$/.test(value)?BigInt(value.split('.')[0])*1_000_000_000n+BigInt((value.split('.')[1]??'').padEnd(9,'0')):null;

// A transport binding's members (the client's devnet transport declaration) and the forms of its labels: a network label, a
// lowercase 64-hex chain identity, and a bounded version or authority identifier, as the client's network binder admits them.
const BINDING_CORE_KEYS=['source','bindingVersion','bindingId','network','chainIdentity','pinVersion','endpoint','transportAuthority'];
const NETWORK=/^[a-z0-9][a-z0-9._-]{0,63}$/,IDENTIFIER=/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/,HEX64=/^[0-9a-f]{64}$/;
const matches=(pattern,value)=>typeof value==='string'&&pattern.test(value);
const keysAre=(value,keys)=>value!==null&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).sort().join()===[...keys].sort().join();
// The optional publication declarations a binding may carry, each with its fixed members and the declaring transport's authority.
const PUBLICATIONS={
  settlementPublication:(d)=>keysAre(d,['artifactKind','authority','phase','phaseIndex','policy','railId'])&&d.policy===DEVNET_SETTLEMENT_POLICY
    &&d.artifactKind==='SettlementEvidence'&&d.phase==='pay-dem'&&d.railId==='demos-native:DEM'&&d.phaseIndex===2,
  deliveryPublication:(d)=>keysAre(d,['artifactKind','authority','phase','phaseIndex','policy'])&&d.policy===DEVNET_DELIVERY_POLICY&&d.artifactKind==='Deliverable'
    &&d.phase==='deliver-storage-program'&&Number.isSafeInteger(d.phaseIndex)&&d.phaseIndex>=0,
  demoArtifactPublication:(d)=>keysAre(d,['artifactKinds','authority','policy'])&&d.policy===DEVNET_DEMO_ARTIFACT_POLICY
    &&[DEVNET_DEMO_ARTIFACT_TYPES,[...DEVNET_DEMO_ARTIFACT_TYPES,'SettlementEvidence']].some((kinds)=>JSON.stringify(d.artifactKinds)===JSON.stringify(kinds)),
};
// A declared authority is a label the client's transport can declare: a canonical `TP1-` label or a `TEST-` fixture label, and for
// the demo artifact policy a run-scoped `TEST-RUN-` one.
const RUN_LABEL=/^TEST-RUN-[A-Za-z0-9._-]{8,80}$/;
function authorityLabelValid(key,authority){
  if(!matches(IDENTIFIER,authority))return false;
  try{authorityLabelOf(authority);}catch{return false;}
  return key!=='demoArtifactPublication'||!authority.startsWith('TEST-')||RUN_LABEL.test(authority);
}
const publicationValid=(key,declaration)=>Object.hasOwn(PUBLICATIONS,key)&&PUBLICATIONS[key](declaration)&&authorityLabelValid(key,declaration.authority);

// The buyer's signed Agreement CREATE, which the seller authenticated on its
// own chain readback before committing and retained. Its binding names the
// network and chain identity the purchase runs on and the buyer's own node
// connection. Returns that binding when every member has its form, the closed
// key set holds and bindingId is the hash of its pin; null otherwise, and when
// none is retained.
function agreementBinding(projection){
  const content=projection?.content,binding=content?.data?.[1]?.metadata?.networkBinding;
  if(typeof content?.network!=='string'||typeof content.chainIdentity!=='string'||binding?.network!==content.network||binding.chainIdentity!==content.chainIdentity)return null;
  return validTransportBinding(binding);
}
function validTransportBinding(binding){
  if(!binding||typeof binding!=='object'||Array.isArray(binding))return null;
  const publications=Object.keys(binding).filter((key)=>!BINDING_CORE_KEYS.includes(key));
  const valid=BINDING_CORE_KEYS.every((key)=>Object.hasOwn(binding,key))&&publications.every((key)=>publicationValid(key,binding[key]))
    &&binding.source===DEVNET_AGREEMENT_SOURCE&&matches(IDENTIFIER,binding.bindingVersion)&&matches(NETWORK,binding.network)&&matches(HEX64,binding.chainIdentity)
    &&matches(IDENTIFIER,binding.pinVersion)&&matches(IDENTIFIER,binding.transportAuthority)&&typeof binding.endpoint==='string'
    &&selectedNodeEndpoint(binding.endpoint,{chainIdentity:binding.chainIdentity})===binding.endpoint&&binding.bindingId===demosNetworkBindingId(binding);
  return valid?binding:null;
}

/** Whether ref is exactly a Demos payment transaction reference: {kind:'demos', txHash (64 lower-case hex), blockNumber (safe integer >= 0)}. */
export const isPaymentTxRef = (ref) => ref !== null && typeof ref === 'object' && !Array.isArray(ref) && Object.keys(ref).sort().join() === 'blockNumber,kind,txHash'
  && ref.kind === 'demos' && typeof ref.txHash === 'string' && /^[0-9a-f]{64}$/.test(ref.txHash) && Number.isSafeInteger(ref.blockNumber) && ref.blockNumber >= 0 && !Object.is(ref.blockNumber, -0);

const PAYMENT_OBSERVATION_LIMITS = Object.freeze({ timeoutMs: 10_000, maxBytes: 1024 });
// The observer must read current chain authority, cap wire bytes before decode,
// and honor signal. Only a fresh reading of this exact job/Agreement is usable,
// and a verified reading must name the payment transaction it verified.
async function freshPaymentReading(observePayment, projection, agreement, now) {
  if (typeof observePayment !== 'function' || !agreement || contentHash(agreement) !== projection.agreementHash) return null;
  const observedAt = now();
  if (!Number.isSafeInteger(observedAt) || observedAt < 0) return null;
  const controller = new AbortController(); let timer;
  const query = { jobId: projection.jobId, agreementHash: projection.agreementHash, agreement: structuredClone(agreement), observedAt, fresh: true };
  try {
    const reading = await Promise.race([Promise.resolve().then(() => controller.signal.aborted ? null : observePayment(query, { ...PAYMENT_OBSERVATION_LIMITS, signal: controller.signal })),
      new Promise(resolve => { timer = setTimeout(() => { controller.abort(); resolve(null); }, PAYMENT_OBSERVATION_LIMITS.timeoutMs); })]);
    const checkedAt = now();
    if (!Number.isSafeInteger(checkedAt) || checkedAt < observedAt) return null;
    if (contentHash(query.agreement) !== projection.agreementHash || reading?.jobId !== projection.jobId || reading.agreementHash !== projection.agreementHash ||
        !Number.isSafeInteger(reading.observedAt) || reading.observedAt < observedAt || reading.observedAt > checkedAt) return null;
    if (reading.disposition === 'verified') { const txRef = structuredClone(reading.paymentTxRef); return isPaymentTxRef(txRef) ? { observed: true, txRef } : null; }
    return reading.disposition === 'absent' ? { observed: false, txRef: null } : null;
  } catch { return null; }
  finally { clearTimeout(timer); controller.abort(); }
}

// The next four functions serve a seller with price talks only.
// Only an absent or fresh session can be treated as no purchase for a Vet write.
// Retained evidence without its Agreement is indeterminate even after manual review.
const holdProjection=(session)=>({jobId:session.jobId,seller:null,buyer:null,listingPin:null,sourceBinding:null,verifiedAgreementBinding:null,
  agreementHash:session.agreementHash??null,amountOs:null,paymentObserved:null,paymentTxRef:null,prePaymentOpen:null});
// The fixed proposal persists its profile and signing pointers before it saves the draft.
const FRESH_SESSION_KEYS=new Set(['jobId','buyerBundle','buyerBundleHash','railPin','twoSidedProfile',
  'agreementSignatureKey','agreementSignatureProposalHash','railPinSigned']);
const isFreshSession=(session)=>Object.keys(session).every(key=>session[key]==null||FRESH_SESSION_KEYS.has(key)
  ||(key==='stage'&&session.stage==='proposed')||(key==='settlementBound'&&session.settlementBound===false));

async function rfqBinding(session,local,liveBinding,talkAllowed,verifyCommitment){
  try{
    const live=validTransportBinding(typeof liveBinding==='function'?liveBinding():null);
    if(!live)return null;
    if(session.commitment==null){
      if(session.agreement!=null||local.chainIdentity!==live.chainIdentity||typeof talkAllowed!=='function'||talkAllowed(session.jobId)!==true)return null;
    }else{
      if(session.commitment.record?.pattern!=='rfq'||typeof verifyCommitment!=='function')return null;
      const checked=await verifyCommitment(session);
      if(checked?.valid!==true||checked.chainIdentity!==live.chainIdentity)return null;
    }
    return live;
  }catch{return null;}
}

// The Agreement of an order of a seller with price talks, or `answer` when the records alone decide.
async function talkAgreement(session,jobId,resolveLocalAgreement){
  if(session===null)return{answer:null};
  if(session?.jobId!==jobId)return{answer:holdProjection({jobId})};
  const held={answer:holdProjection(session)};
  const draft=session.proposal?.plan?.draft,pattern=session.commitment?.record?.pattern;
  const fixed=session.agreementSignedProjection!=null||draft!=null||(session.agreement!=null&&session.agreement.derivedFromPattern!=='rfq')
    ||(pattern!==undefined&&pattern!=='rfq');
  const rfqMark=draft?.derivedFromPattern==='rfq'||session.agreement?.derivedFromPattern==='rfq'||pattern==='rfq';
  if(fixed&&rfqMark)return held;
  let local;
  try{if(!fixed&&typeof resolveLocalAgreement==='function')local=await resolveLocalAgreement(jobId);}
  catch{return held;}
  if(local?.agreement?.derivedFromPattern!=='rfq'){
    const agreement=session.agreement??draft;
    if(rfqMark)return held;
    return agreement?{agreement}:isFreshSession(session)?{answer:null}:held;
  }
  const {agreement}=local;
  try{
    const hash=contentHash(agreement);
    if(agreement.jobId!==jobId||session.agreementHash!==hash||(local.agreementHash!==undefined&&local.agreementHash!==hash)
      ||(session.agreement!=null&&contentHash(session.agreement)!==hash))return held;
  }catch{return held;}
  return{agreement,local};
}

// Seller source: the same purchase shape as the app source, from the seller's
// own durable session. null: the seller has no record of this job (the vet
// records are written before the proposal reaches it), including a session
// that holds neither a proposal draft nor an Agreement yet. false: the record
// names a buyer outside closed access, which the app source refuses too.
// The seller is never told of a buyer-side cancellation; operator-approval.mjs
// holds pre-payment writes for that reason. Seller records alone always keep
// prePaymentOpen null (unknown); false is reserved for known closed purchases.
// Missing current payment authority is null.
/** Resolve snapshots asynchronously; observePayment must return a fresh {disposition,jobId,agreementHash,observedAt},
 * and a verified reading also its paymentTxRef (isPaymentTxRef). paymentObserved is true for verified, false for
 * authoritative absence, and null for indeterminate authority (including a verified reading without a valid
 * paymentTxRef); paymentTxRef is the verified transaction when paymentObserved is true, else null. Before the
 * commitment (a valid signed binding, but neither a stored Agreement nor a commitment) paymentObserved is false and
 * observePayment is not called: the seller stores the Agreement with its finalized commitment and accepts no payment
 * before that. sourceBinding and
 * the frozen verifiedAgreementBinding are both the retained signed Agreement CREATE's checked transport binding, or
 * both null (a draft, or no valid signed binding); without one, observePayment is not called and payment stays null.
 * A seller with price talks also passes their readers. A talked order requires the live binding on the chain of the
 * authorized talk or verified commitment. Without that authority payment stays unknown. */
export function sellerRecordsPurchaseResolver({sessionOf,buyerAccess,now,observePayment,resolveLocalAgreement,liveBinding,talkAllowed,verifyCommitment}){
  // A seller of a fixed price passes no reader of a talk. Its orders take the path below exactly as before.
  const talks=[resolveLocalAgreement,talkAllowed,verifyCommitment].some((reader)=>typeof reader==='function');
  return async(jobId)=>{
    const session=sessionOf(jobId),draft=session?.proposal?.plan?.draft;
    const paymentMarked=session?.payment!=null||session?.paymentWork!=null||session?.nativeEvidenceWork!=null
      ||(session?.settlementBound??false)!==false||session?.settlementCredit!=null;
    // A session that names a price talk is read as one even without those readers, and so is a payment mark with no Agreement,
    // draft or commitment beside it. Any other session without the readers belongs to a fixed price.
    const named=session?.agreement?.derivedFromPattern==='rfq'||draft?.derivedFromPattern==='rfq'||session?.commitment?.record?.pattern==='rfq'
      ||(paymentMarked&&[session.agreement,draft,session.commitment,session.agreementSignedProjection].every((saved)=>saved==null));
    const talk=talks||named?await talkAgreement(session,jobId,resolveLocalAgreement):null;
    if(talk&&Object.hasOwn(talk,'answer'))return talk.answer;
    const agreement=talk?talk.agreement:session?.agreement??session?.proposal?.plan?.draft??null;
    if(!agreement)return null;
    const party=(role)=>agreement?.parties?.find((entry)=>entry.role===role)?.primaryClaim??null;
    const presented=session.buyerBundle?.presentedBy,buyer=party('buyer');
    let buyerAddress;
    try {
      buyerAddress=addressForClaim(buyer);
      if(buyerAddress!==addressForClaim(presented))return false;
    } catch { return false; }
    // Outside closed access only a paid order goes on: the access knows its saved payment, and the reading below must verify it again.
    // An access object that cannot answer for a job refuses every order outside closed access.
    const access=buyerAccess(),outside=!access.allowsWallet(buyerAddress);
    if(outside&&typeof access.assertSellerWallet!=='function')return false;
    if(outside)try{access.assertSellerWallet(buyerAddress,jobId);}catch(error){if(error?.code==='buyer_access_closed')return false;throw error;}
    const ref=agreement?.listingRef,price=agreement?.terms?.price,amount=price?.currency==='DEM'?demOs(price.amount):null;
    const binding=talk?.local?await rfqBinding(session,talk.local,liveBinding,talkAllowed,verifyCommitment):agreementBinding(session.agreementSignedProjection);
    const projection={jobId:session.jobId,seller:party('seller'),buyer,listingPin:ref?{listingId:ref.listingId,version:ref.version,contentHash:ref.contentHash}:null,
      sourceBinding:binding===null?null:structuredClone(binding),verifiedAgreementBinding:binding===null?null:deepFreeze(structuredClone(binding)),
      agreementHash:session.agreementHash??null,amountOs:amount===null?null:amount.toString(),paymentObserved:null,paymentTxRef:null,prePaymentOpen:null};
    // Without a valid signed binding there is no purchase authority to read a payment for.
    if(binding===null)return projection;
    // The agent stores the Agreement only with its finalized commitment and accepts no payment before then, so a session
    // with neither has authoritatively no payment. A commitment without its Agreement is not that state: it stays null.
    // For a seller with price talks a saved payment mark also leaves it unknown.
    const paymentMark=talk&&paymentMarked;
    if((session.agreement??null)===null&&(session.commitment??null)===null&&typeof projection.agreementHash==='string'&&!paymentMark)
      return Object.assign(projection,{paymentObserved:false});
    const payment=await freshPaymentReading(observePayment,projection,session.agreement,now);
    if(outside&&payment?.observed===false)return false;
    Object.assign(projection,{paymentObserved:payment?.observed??null,paymentTxRef:payment?.txRef??null});
    return projection;
  };
}

// Seller source: jobs whose verified Deliverable still awaits its delivery
// evidence readback. The seller reached delivery-ready and has not read the
// evidence back (it would then be delivered).
export function sellerHeldEvidenceJobs(sessions){
  return sessions.filter((session)=>session?.settlementCredit!=='indeterminate'&&session?.stage==='delivery-ready'&&session.deliveryReady&&session.nativeEvidenceWork&&(!session.nativeEvidenceWork.deliveryFirst||session.nativeEvidenceWork.nativeReceipt)).map((session)=>({jobId:session.jobId}));
}

// Shown with the manual approval of a pre-payment write the seller policy held.
export function sellerHoldNotice(request){
  return['CompositeVerificationRecord','FinalityCommitmentRecord'].includes(request?.content?.artifactKind)
    ?'Seller policy reads purchases from seller records only. They cannot show a buyer-side cancellation, nor, before the Agreement proposal, the purchase itself. Approve this exact pre-payment seller transaction only if you know the purchase is still open.'
    :null;
}
