import { activeRig, readEvidence } from '@kynesyslabs/dacs/rig';
import { rememberNetwork, TP1_PROFILE_REVISION } from '@kynesyslabs/dacs/wire';
import { PHASE1_PROFILE_REVISION } from '@kynesyslabs/dacs/ingress/v1';
import { twoSidedProfile } from '../dacs/session-admission.mjs';
import { endedVetWrite } from '../dacs/two-sided-host.mjs';
import { vetDecisionHistory } from './unsigned-vet.mjs';
import { addressHistory } from './approval-history.mjs';
import { appendApprovalLedgerLine, assertApprovalLedgerDirectoryCreatable, syncApprovalLedger as syncContextLedger } from './approval-ledger-append.mjs';
import { dirname, resolve } from 'node:path';
import { mkdir, readFile } from 'node:fs/promises';
import { readFileSync, statSync, truncateSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { stopRequested, stopSignal } from './stop-request.mjs';
import { askTerminalApproval, terminalApprovalAvailable } from './terminal-approval-prompt.mjs';
import { admitRawJson, canonicalDemosAgentPublicKey, canonicalize, compositeVerificationAddress, contentHash, finalityCommitmentAddress, isCanonicalJobId, isCompositeVerificationRecord, isFinalityCommitmentRecord, isSettlementEvidence, paymentEvidenceAddress, sameCanonicalClaimIdentity, validateSettlementEvidenceStructure } from '@kynesyslabs/dacs';
import { acquireSellerStateLock, sellerLockProof } from './seller-state-lock.mjs';
import { isPaymentTxRef } from './seller-purchase-source.mjs';
import { isDevnetPurchasedReport } from './deliverable.mjs';
import { buildStorageProgramCreatePayload } from '../dacs/wallet-transactions.mjs';
import { DEVNET_DEMO_ARTIFACT_KIND, DEVNET_DEMO_ARTIFACT_POLICY } from '../dacs/devnet-source.mjs';
import { sellerDiagnostic } from '../seller-diagnostics.mjs';
import { currentCreateOperation } from './create-operation.mjs';
import { announcedOperation, linkSignLine, signLineOfThisProcess } from './wallet-asks.mjs';

const sha=(value)=>createHash('sha256').update(value).digest('hex');
const OS=/^(0|[1-9][0-9]*)$/,POSITIVE_OS=/^[1-9][0-9]*$/,HASH=/^[0-9a-f]{64}$/;
const EVIDENCE_FORMAT='dacs-node2-operator-approval-evidence/v1';
const ATTEMPT_FORMAT='dacs-node2-seller-policy-attempt/v1';
const SIGN_FORMAT='dacs-node2-seller-policy-sign-authorization/v1';
const CONTEXT_FORMAT='dacs-node2-seller-context-admission/v1';
const ASKED_FORMAT='dacs-node2-seller-policy-wallet-asked/v1';
const CLOSED_FORMAT='dacs-node2-seller-policy-wallet-closed/v1';
export const SELLER_POLICY_MAX_WRITES=6;
export const SELLER_POLICY_WINDOW_MS=3_600_000;

// Decision windows belong to live requests. Recorded expiry belongs to the matching ledger entry.
const decisions=new WeakMap(),expiredManual=new WeakSet();
function decisionWindow(clock,start,recordExpiry){
  const steady=performance.now();
  return {ended:false,recordExpiry,expired(){
    let at;try{at=clock();}catch{at=NaN;}
    this.ended ||= !Number.isSafeInteger(at)||at<start||at-start>=SELLER_POLICY_WINDOW_MS||performance.now()-steady>=SELLER_POLICY_WINDOW_MS;
    return this.ended;
  }};
}
// Each payment phase has a rolling hour across all jobs. The fee cap covers
// the larger of the declared debit and confirmed sender removals.
const CONTEXT_START_PLACES=10;
// Preserve the before-payment ceilings when the CLI passes validated settings to the policy.
const beforeLimits=new WeakMap();
export const SELLER_POLICY_DEFAULTS=Object.freeze({maxWriteTotalOs:'50000000000',maxWritesPerHour:24,maxTotalOsPerHour:'1200000000000'});
const count=(value)=>Number.isSafeInteger(value)&&value>=0;
const exact=(value,keys)=>value&&typeof value==='object'&&!Array.isArray(value)&&canonicalize(Object.keys(value).sort())===canonicalize([...keys].sort());
// The seller kit has one purchase source. Reject stale app configuration.
export function sellerPurchaseSource(value){
  if(value!==undefined&&value!=='seller')throw new TypeError('sellerApproval.purchaseSource must be "seller"');
  return 'seller';
}
// With seller records, an otherwise approvable write before payment is held
// for exact manual approval: the seller has no record of the job before the
// proposal reaches it, and is never told of a buyer-side cancellation.
const HOLD_REASONS=new Set(['seller-record-missing','cancellation-unknown']);
// The closed manual table: the only policy reasons exact manual approval may
// waive, by when the write happens. Before payment, the seller-records holds;
// after payment, a write the buyer paid for that only a limit refuses. Every
// other reason is final, and an error is never a reason.
const MANUAL_REASONS=Object.freeze({before:HOLD_REASONS,after:new Set(['write-fee-cap','job-write-limit','hourly-write-limit','hourly-dem-limit'])});
const HELD_REASONS=new Set([...MANUAL_REASONS.before,...MANUAL_REASONS.after]);
const paymentPhase=(kind)=>BEFORE_PAYMENT.has(kind)?'before':'after';
const manualReason=(kind,reason)=>MANUAL_REASONS[paymentPhase(kind)].has(reason);
// Refusals that hold only for now: nothing was signed, so the write is left undecided and is decided again later.
// Hourly write and DEM limits defer writes in either phase; paid writes also wait for operator budget, open sign lines and manual limits.
const HOURLY_LIMITS=new Set(['hourly-write-limit','hourly-dem-limit']);
const notNow=(kind,reason)=>HOURLY_LIMITS.has(reason)||(AFTER_PAYMENT.has(kind)&&reason==='operator-fee-budget')||(paymentPhase(kind)==='after'&&(reason==='sign-authorization-open'||manualReason(kind,reason)));
// Final before-payment Vet decisions. Keep the order open for review if payment was observed or the purchase state is unknown.
const FINAL_VET_REFUSALS=new Set([
  'operator-fee-budget','request-shape','debit','write-fee-cap','artifact','artifact-structure','logical-address',
  'purchase-closed','evaluated-party','job-write-limit','request-changed',
]);
// Validates the optional operator config field. Absent, it is seller policy
// with the limits above. Manual stays exactly {mode:'manual'}; policy may set
// its limits, each defaulting as above. purchaseSource is validated on its own
// and is not part of the settings.
export function sellerApprovalSettings(value){
  if(value===undefined)value={mode:'policy'};
  if(beforeLimits.has(value))return value;
  if(value&&typeof value==='object'&&!Array.isArray(value)&&Object.hasOwn(value,'purchaseSource')){const{purchaseSource,...rest}=value;sellerPurchaseSource(purchaseSource);value=rest;}
  if(!value||typeof value!=='object'||Array.isArray(value)||!['manual','policy'].includes(value.mode)||(value.mode==='manual'&&!exact(value,['mode'])))throw new TypeError('sellerApproval must name exact manual or policy mode');
  if(value.mode==='manual')return Object.freeze({mode:'manual'});
  if(Object.keys(value).some(key=>key!=='mode'&&!Object.hasOwn(SELLER_POLICY_DEFAULTS,key)))throw new TypeError('sellerApproval policy accepts only maxWriteTotalOs, maxWritesPerHour and maxTotalOsPerHour');
  const limits={mode:'policy',...SELLER_POLICY_DEFAULTS,...value};
  if(typeof limits.maxWriteTotalOs!=='string'||!POSITIVE_OS.test(limits.maxWriteTotalOs))throw new TypeError('sellerApproval.maxWriteTotalOs must be a positive canonical OS string');
  if(!Number.isSafeInteger(limits.maxWritesPerHour)||limits.maxWritesPerHour<1||limits.maxWritesPerHour>1000)throw new TypeError('sellerApproval.maxWritesPerHour must be an integer from 1 to 1000');
  if(typeof limits.maxTotalOsPerHour!=='string'||!POSITIVE_OS.test(limits.maxTotalOsPerHour)||BigInt(limits.maxTotalOsPerHour)<BigInt(limits.maxWriteTotalOs))throw new TypeError('sellerApproval.maxTotalOsPerHour must be a positive canonical OS string of at least maxWriteTotalOs');
  const cap=BigInt(limits.maxWriteTotalOs),total=BigInt(limits.maxTotalOsPerHour);
  if(TP1_PROFILE_REVISION===PHASE1_PROFILE_REVISION&&sellerStartsPerHour(limits)<1)
    throw new TypeError('sellerApproval.maxWritesPerHour and sellerApproval.maxTotalOsPerHour must allow six writes per hour for one whole purchase');
  const configured=Object.keys(SELLER_POLICY_DEFAULTS).some(key=>Object.hasOwn(value,key));
  beforeLimits.set(limits,{
    limitStarts:!Object.hasOwn(value,'maxWritesPerHour'),
    maxWritesPerHour:configured&&limits.maxWritesPerHour>=SELLER_POLICY_MAX_WRITES?limits.maxWritesPerHour-3:limits.maxWritesPerHour,
    maxTotalOsPerHour:configured&&total>=cap*BigInt(SELLER_POLICY_MAX_WRITES)?total-3n*cap:total,
  });
  return Object.freeze(limits);
}

/** Writes after observed payment get half of each hourly limit, rounded up. */
export function hourlyShare({maxWritesPerHour,maxTotalOsPerHour},paid){
  const total=BigInt(maxTotalOsPerHour),writes=Math.floor(maxWritesPerHour/2),totalOs=total/2n;
  return paid?{writes:maxWritesPerHour-writes,totalOs:total-totalOs}:{writes,totalOs};
}

/** Each start needs room for two Vet writes and a commitment at the per-write ceiling. */
export function sellerStartsPerHour(limits){
  const{writes,totalOs}=hourlyShare(limits,false),byDem=totalOs/(3n*BigInt(limits.maxWriteTotalOs));
  return byDem<BigInt(Math.floor(writes/3))?Number(byDem):Math.floor(writes/3);
}

// A held write is one attempt with one durable attemptId: its hold line (a
// refused policy line with a hold reason) opens it, and its manual line and
// its confirmation (a policy reservation with policyHold) carry the same id.
// Every attempt ends in one terminal row: released, with one of these
// reasons, for anything refused or released before issuance, or the outcome
// of its reservation. Lines without an attemptId keep the older counting.
// 'unconfirmed-at-restart' was written by earlier builds, whose restart
// released attempts; it still reads. 'unsent-at-restart' is also written by
// releaseUnsent, for a write its caller proved was never sent. 'never-signed'
// ends the sign line of a process that is gone, on the wallet's proof, and
// 'never-executed' one whose key was asked, on the chain's proof that nothing
// signed for it can run (never-signed-line.mjs).
const ATTEMPT_ID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const RELEASE_REASONS=new Set(['manual-declined','replaced','confirmation-mismatch','confirmation-refused','wallet-released','unconfirmed-at-restart','unsent-at-restart','sign-authorization-failed','operator-released','manual-undecided','never-signed','never-executed','approval-expired']);

// Seller records: the ledger names the three issuance journals it is bound to
// in one header line, written by operator.mjs before any approval and never
// rewritten. Restart decides reservations from exactly those journals.
export const SELLER_LEDGER_HEADER_FORMAT='dacs-seller-approval-ledger-journals/v1';
// Every other line format of the ledger (operator.mjs repairs a torn header
// only where it cannot be the start of one of these).
export const SELLER_LEDGER_LINE_FORMATS=Object.freeze([EVIDENCE_FORMAT,ATTEMPT_FORMAT,SIGN_FORMAT,CONTEXT_FORMAT,ASKED_FORMAT,CLOSED_FORMAT]);
export const SELLER_ISSUANCE_JOURNALS=Object.freeze(['node2-transport.sqlite','seller-artifacts.sqlite','seller-wallet.sqlite']);
export const sellerIssuanceJournalIds=(value)=>exact(value,SELLER_ISSUANCE_JOURNALS)&&SELLER_ISSUANCE_JOURNALS.every(name=>/^[a-f0-9]{32}$/.test(value[name]??''));
// The reservations restart reconciliation looks up in the issuance journals:
// approved policy lines with a reservationId and no completion. It never
// releases them; authenticated retained CREATE inclusion can spend them. Everything else it holds without
// them (open held attempts) or holds unlabelled (older approvals).
// operator.mjs binds an unbound ledger only when none exist.
export const decidedFromJournals=(row)=>row.policy&&row.decision==='approved'&&row.outcome===null&&typeof row.reservationId==='string';

function advancesClosingBlock(line,block,legacy=false){
  const built=Object.hasOwn(Object(block),'build'),prior=line.closingBlock;
  return exact(block,['number','hash',...(built?['build']:[])])&&count(block.number)&&HASH.test(block.hash)
    &&block.number>(prior?.number??line.referenceBlock)
    &&(built?typeof block.build==='string'&&block.build.length>0&&(!prior||prior.build===block.build):legacy&&!prior);
}

// Seller records: a sign-authorized line is retained, and synced, before the
// policy lets the wallet sign. It opens
// the reservation with the exact request bytes it authorizes; the
// confirmation line carries the same reservationId, and only a completion
// line ends it. A sign line marked retained:true (payment evidence only, never
// with an attemptId) is a retained authorization, held by id for its caller
// (approve.retained); an unmarked one is a session write's. A session write's
// line names its operation (operationId) when its wallet promised to have it
// marked: one synced wallet-asked line (walletAsked) then comes before its key
// is called. A line without operationId promises nothing about the key. The
// wallet-asked line names the account number and the reference block of the
// transaction the key is asked for (referenceBlock; null for a line without
// them or whose number is not the approved one, which nothing can prove over),
// and wallet-closed lines can advance the closing block (number, hash and build)
// used for the proof only on the same node build.
// Reads decisions, held attempts and exact attempt completions for the policy
// limits. Lines written before request bytes
// were retained (older manual approvals) carry no requestBytes: they cannot be
// attributed to a job and were never policy decisions, so they count towards
// neither limit. Any other malformed line fails closed. `written` keeps every
// line that decided a write, those included with a null request.
// The read-only health report counts the same ledger as admission.
export function parsePolicyLedger(text,saved=undefined){
  const malformed=()=>{throw new Error('seller approval evidence is malformed');};
  // waivers: each waivable refusal line by its waiverId, and whether the manual line that names it has been read.
  const rows=[],byReservationId=new Map(),attempts=new Map(),waivers=new Map(),written=[],manual=new Map();
  const wrote=(row,request)=>written.push({request,approvalHash:row.approvalHash,approved:row.format===SIGN_FORMAT||row.decision==='approved',...(row.confirmation?{confirmed:true}:{})});
  let header=null,lineNumber=0,seenEntry=false;
  // A line that fails keeps its error; ledgerLine (1-based) names that line.
  try{for(const line of text.split('\n')){
    lineNumber++;
    if(!line.trim())continue;
    const row=readEvidence(JSON.parse(line)),first=!seenEntry;seenEntry=true;
    saved?.push(row);
    if(row?.format===SELLER_LEDGER_HEADER_FORMAT){
      if(header||!first||!exact(row,['format','journals','recordedAt'])||!sellerIssuanceJournalIds(row.journals)||!Number.isSafeInteger(row.recordedAt)||row.recordedAt<0)malformed();
      header=row;continue;
    }
    if(row?.format===SIGN_FORMAT){
      const optional=['attemptId','retained','operationId','vetAskVersion'].filter(key=>Object.hasOwn(row,key));
      if(!exact(row,['format','reservationId','approvalHash','requestBytes','totalOs','recordedAt',...optional])||(Object.hasOwn(row,'retained')&&(row.retained!==true||optional.length>1))
        ||(Object.hasOwn(row,'operationId')&&(typeof row.operationId!=='string'||!row.operationId))
        ||!ATTEMPT_ID.test(row.reservationId??'')||byReservationId.has(row.reservationId)||typeof row.requestBytes!=='string'||sha(row.requestBytes)!==row.approvalHash
        ||(typeof row.totalOs!=='string'||!OS.test(row.totalOs))||!Number.isSafeInteger(row.recordedAt)||row.recordedAt<0)malformed();
      const request=JSON.parse(row.requestBytes);
      if(Object.hasOwn(row,'vetAskVersion')&&(row.vetAskVersion!==1||!row.operationId||!row.attemptId||request?.content?.artifactKind!=='CompositeVerificationRecord'))malformed();
      if(request?.content?.debit?.totalOs!==row.totalOs||(row.retained&&!isPaymentEvidence(request)))malformed();
      // A held write is sign-authorized once, while its attempt is open.
      const attempt=Object.hasOwn(row,'attemptId')?attempts.get(row.attemptId):null;
      if(attempt===undefined||(attempt&&(attempt.outcome!==null||attempt.reservation||attempt.approvalHash!==row.approvalHash)))malformed();
      const entry={decision:'approved',policy:true,held:Boolean(attempt),signAuthorized:true,retained:row.retained===true,confirmed:null,jobId:request?.content?.jobId??null,artifactKind:request?.content?.artifactKind??null,totalOs:row.totalOs,recordedAt:row.recordedAt,
        reservationId:row.reservationId,approvalHash:row.approvalHash,outcome:null,attemptId:attempt?row.attemptId:null,operationId:row.operationId??null,walletAsked:false,...(row.vetAskVersion?{vetAskVersion:1}:{}),request,originLine:attempt?attempt.originLine:lineNumber};
      rows.push(entry);byReservationId.set(row.reservationId,entry);wrote(row,request);
      if(attempt)attempt.reservation=entry;
      continue;
    }
    if(row?.format===ASKED_FORMAT){
      // The wallet is asked once, under an open sign line that names its operation.
      const line=byReservationId.get(row.reservationId),named=['nonce','referenceBlock'].filter(key=>Object.hasOwn(row,key));
      if(!exact(row,['format','reservationId','approvalHash','recordedAt',...named])||!count(row.recordedAt)||line?.signAuthorized!==true||line.operationId===null
        ||line.approvalHash!==row.approvalHash||line.outcome!==null||line.walletAsked||(named.length>0&&!(count(row.nonce)&&count(row.referenceBlock))))malformed();
      line.walletAsked=true;line.referenceBlock=row.nonce===line.request.content.nonce?row.referenceBlock:null;
      continue;
    }
    if(row?.format===CLOSED_FORMAT){
      // Only a higher block on the same build can advance an open line.
      // An earlier version saved it without the node build it was read on: the line reads, and its proof keeps it held.
      const line=byReservationId.get(row.reservationId),block=row.closingBlock;
      if(!exact(row,['format','reservationId','approvalHash','closingBlock','recordedAt'])||!count(row.recordedAt)||line?.walletAsked!==true||line.referenceBlock===null||line.approvalHash!==row.approvalHash
        ||line.outcome!==null||!advancesClosingBlock(line,block,true))malformed();
      line.closingBlock=block;
      continue;
    }
    if(row?.format===CONTEXT_FORMAT){contextLedgerLine(row,rows,malformed,lineNumber);continue;}
    if(row?.format===ATTEMPT_FORMAT){
      if(!exact(row,['format','approvalHash','outcome','recordedAt',...['reservationId','attemptId','reason'].filter(key=>Object.hasOwn(row,key))])||!HASH.test(row.approvalHash??'')
        ||!['spent','released'].includes(row.outcome)||!Number.isSafeInteger(row.recordedAt)||row.recordedAt<0
        ||(Object.hasOwn(row,'reservationId')&&(typeof row.reservationId!=='string'||!row.reservationId))||(Object.hasOwn(row,'reason')&&(row.outcome!=='released'||!RELEASE_REASONS.has(row.reason))))malformed();
      const attempt=Object.hasOwn(row,'attemptId')?attempts.get(row.attemptId):null;
      if(attempt===undefined||(attempt&&(attempt.outcome!==null||attempt.approvalHash!==row.approvalHash)))malformed();
      if(Object.hasOwn(row,'reservationId')){
        const reservation=byReservationId.get(row.reservationId);
        if(!reservation?.policy||reservation.decision!=='approved'||reservation.approvalHash!==row.approvalHash||reservation.outcome!==null||row.recordedAt<reservation.recordedAt||reservation.attemptId!==(row.attemptId??null))malformed();
        reservation.outcome=row.outcome;reservation.completedAt=row.recordedAt;if(row.reason==='never-executed')reservation.neverRuns=true;
      // An attempt with no confirmed reservation can only be released.
      }else if(!attempt||attempt.reservation||row.outcome!=='released'||!Object.hasOwn(row,'reason'))malformed();
      if(attempt){attempt.outcome=row.outcome;attempt.reason=row.reason??null;}
      continue;
    }
    if(!row||typeof row!=='object'||Array.isArray(row)||row.format!==EVIDENCE_FORMAT||!['approved','rejected'].includes(row.decision)||!HASH.test(row.approvalHash??''))malformed();
    if(!Object.hasOwn(row,'requestBytes')){if(Object.hasOwn(row,'approvalMode')||Object.hasOwn(row,'attemptId')||Object.hasOwn(row,'waiverId'))malformed();wrote(row,null);continue;}
    if(typeof row.requestBytes!=='string'||sha(row.requestBytes)!==row.approvalHash)malformed();
    const policyRow=Object.hasOwn(row,'approvalMode');
    if(policyRow&&(row.approvalMode!=='policy'||(row.decision==='approved'&&(!Number.isSafeInteger(row.recordedAt)||(typeof row.totalOs!=='string'||!OS.test(row.totalOs))))))malformed();
    // A confirmation of a sign-authorized reservation carries its reservationId.
    const authorized=Object.hasOwn(row,'reservationId')?byReservationId.get(row.reservationId):undefined;
    const linked=authorized?.signAuthorized===true&&authorized.confirmed===null&&authorized.outcome===null&&policyRow&&Boolean(row.confirmation)
      &&authorized.approvalHash===row.approvalHash&&authorized.attemptId===(row.attemptId??null);
    if(Object.hasOwn(row,'reservationId')&&(!policyRow||typeof row.reservationId!=='string'||!row.reservationId||(byReservationId.has(row.reservationId)&&!linked)))malformed();
    // A held write the operator approved, completed at confirmation as a policy reservation.
    if(Object.hasOwn(row,'policyHold')&&(!policyRow||!HELD_REASONS.has(row.policyHold)||!row.confirmation))malformed();
    let attempt=null,opened=false;
    if(Object.hasOwn(row,'attemptId')){
      if(typeof row.attemptId!=='string'||!ATTEMPT_ID.test(row.attemptId)||Object.hasOwn(row,'manualApproved'))malformed();
      attempt=attempts.get(row.attemptId);
      if(policyRow&&!Object.hasOwn(row,'policyHold')){
        // The hold opens the attempt.
        if(attempt||row.decision!=='rejected'||!HELD_REASONS.has(row.policyReason))malformed();
        attempt={approvalHash:row.approvalHash,jobId:null,manual:false,answered:false,reservation:null,outcome:null,reason:null,originLine:lineNumber};attempts.set(row.attemptId,attempt);opened=true;
      }else if(!attempt||attempt.outcome!==null||attempt.approvalHash!==row.approvalHash||(attempt.reservation&&!(linked&&attempt.reservation===authorized))||(!policyRow&&attempt.answered))malformed();
    }
    const request=JSON.parse(row.requestBytes),declared=request?.content?.debit?.totalOs;
    if(Object.hasOwn(row,'resumeOf')){
      const prior=byReservationId.get(row.resumeOf);
      if(!opened||!prior?.signAuthorized||!prior.walletAsked||prior.retained||prior.closingBlock||prior.outcome!==null
        ||prior.approvalHash!==row.approvalHash||JSON.stringify(prior.request)!==row.requestBytes)malformed();
      attempt.resumeOf=row.resumeOf;
    }
    if(!opened)wrote(row,request);
    // A refusal line with a waiverId records a waivable refusal of a payment-evidence write. The operator's answer to it is
    // the one manual line that names that waiverId, which is no write of its own; any other manual line is a write.
    let answer=false;
    if(Object.hasOwn(row,'waiverId')){
      if(typeof row.waiverId!=='string'||!ATTEMPT_ID.test(row.waiverId)||Object.hasOwn(row,'attemptId')||Object.hasOwn(row,'reservationId')||Object.hasOwn(row,'policyHold')||Object.hasOwn(row,'manualApproved'))malformed();
      const waiver=waivers.get(row.waiverId);
      if(policyRow){
        if(waiver||row.decision!=='rejected'||!isPaymentEvidence(request)||!MANUAL_REASONS.after.has(row.policyReason))malformed();
        waivers.set(row.waiverId,{approvalHash:row.approvalHash,answered:false});
      }else{
        if(!waiver||waiver.answered||waiver.approvalHash!==row.approvalHash)malformed();
        waiver.answered=answer=true;
      }
    }
    // An open attempt holds its declared debit (below).
    if(opened){
      if((typeof declared!=='string'||!OS.test(declared))||!Number.isSafeInteger(row.recordedAt)||row.recordedAt<0)malformed();
      Object.assign(attempt,{totalOs:declared,recordedAt:row.recordedAt,request,holdReason:row.policyReason});
    }
    // A manual confirmation annotates its existing approval, not a second write.
    if(Object.hasOwn(row,'manualApproved')){if(row.manualApproved!==true||policyRow||!row.confirmation)malformed();continue;}
    if(policyRow&&row.decision==='approved'&&(typeof declared!=='string'||!OS.test(declared)))malformed();
    const totalOs=policyRow&&row.decision==='approved'&&BigInt(declared)>BigInt(row.totalOs)?declared:row.totalOs;
    // The confirmation decides nothing about the hold: the reservation stays
    // one row, counted until its completion line, whatever the decision.
    if(linked){authorized.confirmed=row.decision;authorized.confirmation=row.confirmation;if(row.decision==='approved')authorized.totalOs=totalOs;continue;}
    const entry={decision:row.decision,policy:policyRow,held:Object.hasOwn(row,'policyHold'),...(answer?{retainedAnswer:true}:{}),jobId:request?.content?.jobId??null,artifactKind:request?.content?.artifactKind??null,totalOs,recordedAt:row.recordedAt,
      reservationId:row.decision==='approved'?row.reservationId:null,approvalHash:row.approvalHash,outcome:null,attemptId:attempt?row.attemptId:null,request,originLine:attempt?attempt.originLine:lineNumber};
    if(policyRow&&!attempt&&row.decision==='rejected'){
      if(entry.artifactKind==='CompositeVerificationRecord'){
        if(!Object.hasOwn(row,'confirmation')&&!Object.hasOwn(row,'reservationId')&&FINAL_VET_REFUSALS.has(row.policyReason))entry.finalVetRefusal=true;
        else if(row.policyReason!=='sign-authorization-open'&&!HOURLY_LIMITS.has(row.policyReason))entry.openQuestion=true;
      }else if(manualReason(entry.artifactKind,row.policyReason))entry.openQuestion=true;
    }
    if(!policyRow&&!answer&&!attempt){
      const approvals=manual.get(row.approvalHash)??[];
      if(row.decision==='approved'){approvals.push(entry);manual.set(row.approvalHash,approvals);}
      else if(row.reason==='approval-expired'&&approvals.length)expiredManual.add(approvals.pop());
    }
    rows.push(entry);
    if(typeof entry.reservationId==='string')byReservationId.set(entry.reservationId,entry);
    if(attempt){
      attempt.jobId??=entry.jobId;
      if(!policyRow){attempt.answered=true;if(row.decision==='approved')attempt.manual=true;}
      if(entry.held&&row.decision==='approved')attempt.reservation=entry;
    }
  }}catch(error){if(error&&typeof error==='object')error.ledgerLine??=lineNumber;throw error;}
  // An attempt without its completion line holds one write and its declared
  // debit against both limits, whether or not it reached sign authority: a
  // ledger restored from an older copy can lack its manual approval and sign
  // line. From its reservation (sign-authorized line, or an earlier build's
  // confirmation) on, that row holds it instead.
  // originLine: the ledger line a row's write started on. Every row of a held
  // attempt keeps its opening line; any other row has its own.
  for(const[attemptId,attempt]of attempts)if(attempt.outcome===null&&!attempt.reservation){
    rows.push({decision:'approved',policy:true,held:true,openAttempt:true,jobId:attempt.jobId,artifactKind:attempt.request?.content?.artifactKind??null,totalOs:attempt.totalOs,recordedAt:attempt.recordedAt,reservationId:null,approvalHash:attempt.approvalHash,outcome:null,attemptId,request:attempt.request,originLine:attempt.originLine});
    if(attempt.resumeOf)rows.at(-1).resumeOf=attempt.resumeOf;
  }
  return{rows,attempts,waivers,header,written};
}

// Context route reservations (createSellerContextAdmission) in the ledger: a
// hold line opens one, a release line ends it (a repeated release changes
// nothing), a refusal line is the decision log only. A hold enters the rows
// as {contextHold, jobId, effect, writes, totalOs, recordedAt, released,
// releasedLine (the first release line), originLine}; contextHoldRows turns it into outstanding writes.
function contextLedgerLine(row,rows,malformed,lineNumber){
  if(row.event==='refused'){
    if(!exact(row,['format','event','jobId','buyer','reason','recordedAt'])||typeof row.reason!=='string'||!Number.isSafeInteger(row.recordedAt))malformed();
    return;
  }
  if(row.event==='hold'){
    if(!exact(row,['format','event','holdId','jobId','effect','writes','totalOs','recordedAt'])||typeof row.holdId!=='string'||!row.holdId||rows.some(entry=>entry.contextHold===row.holdId)
      ||!isCanonicalJobId(row.jobId)||!HASH.test(row.effect??'')||!Number.isSafeInteger(row.writes)||row.writes<1||row.writes>SELLER_POLICY_MAX_WRITES||(typeof row.totalOs!=='string'||!POSITIVE_OS.test(row.totalOs))
      ||!Number.isSafeInteger(row.recordedAt)||row.recordedAt<0)malformed();
    rows.push({contextHold:row.holdId,jobId:row.jobId,effect:row.effect,writes:row.writes,totalOs:row.totalOs,recordedAt:row.recordedAt,released:false,originLine:lineNumber});
    return;
  }
  const hold=rows.find(entry=>entry.contextHold===row.holdId);
  if(row.event!=='release'||!exact(row,['format','event','holdId','jobId','recordedAt'])||!hold||hold.jobId!==row.jobId||!Number.isSafeInteger(row.recordedAt)||row.recordedAt<0||row.recordedAt<hold.recordedAt)malformed();
  hold.released=true;hold.releasedLine??=lineNumber;
}

// Each open context hold counts its unconverted writes as outstanding policy
// reservations at the write fee cap it was taken with. A policy-approved Vet
// write of that job converts one only if its write started on a later ledger
// line than the hold (originLine): every ledger line is appended under the
// policy lock, so line order is the order admission saw, and approving,
// signing or completing an attempt never moves it. Clocks play no part. A row
// without an originLine converts nothing. Writes are taken in line order, not
// in the order the rows are listed (an open attempt is listed last). A write
// that started while a released hold was open may have been that hold's, so it
// takes the hold that ends first and an open hold keeps its slot counted.
// `converting` is the write being decided, which has no line yet: it takes one
// of its job's held writes instead of adding a new one.
function contextHoldRows(ledger,converting=null){
  ledger=distinctDebits(ledger);
  const vet=(row,jobId)=>row.decision==='approved'&&row.policy&&row.outcome!=='released'&&row.jobId===jobId&&row.artifactKind==='CompositeVerificationRecord';
  const vetJob=converting?.artifactKind==='CompositeVerificationRecord'?converting.jobId:null;
  let converted=false;
  const holds=ledger.filter(row=>row.contextHold).map(hold=>({hold,remaining:hold.writes,end:hold.released?hold.releasedLine??Infinity:Infinity}));
  const writes=ledger.filter(row=>!row.contextHold&&Number.isSafeInteger(row.originLine)).sort((a,b)=>a.originLine-b.originLine);
  // One write consumes one slot across all holds, including holds retained
  // across a shutdown and a replacement hold for the same job.
  for(const row of writes){
    let chosen=null;
    for(const slot of holds){
      if(slot.remaining>0&&vet(row,slot.hold.jobId)&&row.originLine>slot.hold.originLine&&row.originLine<slot.end&&(!chosen||slot.end<chosen.end))chosen=slot;
    }
    if(chosen)chosen.remaining--;
  }
  const rows=[...ledger];
  for(const{hold,remaining}of holds.filter(slot=>!slot.hold.released)){
    let open=remaining;
    if(!converted&&vetJob===hold.jobId&&open>0){open-=1;converted=true;}
    for(let index=0;index<open;index++)rows.push({decision:'approved',policy:true,outcome:null,jobId:hold.jobId,totalOs:hold.totalOs,contextSlot:hold.contextHold});
  }
  return {rows,converted};
}
// Include unconverted slots for admission, approval and the operator report.
export function withContextHolds(ledger,converting=null){
  return contextHoldRows(ledger,converting).rows;
}

// A resume question and its manual answer share the open sign line's debit. Keep both in the
// ledger. Without that exact live reservation the question still counts in full.
function distinctDebits(rows){
  const questions=rows.filter(row=>row.openAttempt&&row.resumeOf);
  if(!questions.length)return rows;
  const active=new Set(rows.filter(row=>row.signAuthorized&&row.walletAsked&&row.outcome===null).map(row=>row.reservationId));
  const covered=new Set(questions.filter(row=>active.has(row.resumeOf)).map(row=>row.attemptId));
  return rows.filter(row=>!covered.has(row.attemptId));
}

// Open approvals stay held, spent ones count for an hour, and released ones
// leave immediately. A missing kind counts once in each phase.
function hourlyRows(ledger,at,phase){
  return ledger.filter(row=>row.policy&&row.decision==='approved'&&row.outcome!=='released'
    &&(row.outcome===null||row.completedAt>at-SELLER_POLICY_WINDOW_MS)
    &&(phase===undefined||(row.contextSlot?phase==='before':!row.artifactKind||paymentPhase(row.artifactKind)===phase)));
}
export function heldPolicyBudget(ledger,at,phase){
  const held=hourlyRows(distinctDebits(ledger),at,phase);
  return {writes:held.length,totalOs:held.reduce((sum,row)=>sum+BigInt(row.totalOs),0n)};
}

// A null lookup uses the smaller share. Phase 0 can run without a reader.
function budgetProfile(policy,jobId,mode){
  const profile=policy.purchaseProfile?.(jobId);
  return profile===undefined&&mode==='counterparty'?null:profile;
}

// A manual yes waives one limit. All other job and phase limits apply.
function budgetRefusal({jobId,totalOs,at,limits,writes,snapshot,converting=null,waived=null,profile}){
  const{rows:ledger,attempts}=snapshot;
  // A released attempt counts towards neither limit, nor does the operator's answer to a retained waiver, the manual
  // line that names its refusal (its write is the retained sign line, counted by its own outcome).
  const {rows,converted}=contextHoldRows(ledger,converting);
  const live=rows.filter(row=>row.decision==='approved'&&row.outcome!=='released'&&attempts.get(row.attemptId)?.outcome!=='released'&&!row.retainedAnswer);
  // An attempt (its hold, manual line and reservation) is one write for the
  // job. Older lines: a held reservation and the manual line for the same
  // bytes are one write.
  const manualLines=new Set(live.filter(row=>!row.policy&&!row.attemptId).map(row=>row.approvalHash));
  const jobRows=live.filter(row=>row.jobId===jobId&&!(row.held&&!row.attemptId&&manualLines.has(row.approvalHash)));
  if(waived!=='job-write-limit'&&jobRows.filter(row=>!row.attemptId).length+new Set(jobRows.map(row=>row.attemptId).filter(Boolean)).size+writes>SELLER_POLICY_MAX_WRITES)return 'job-write-limit';
  const phase=converting===null?'before':paymentPhase(converting.artifactKind);
  const recent=heldPolicyBudget(live,at,phase);
  // The split is an additional ceiling for this saved order. A manual
  // exception cannot spend the other half. Count the same ledger snapshot.
  if(profile===null||twoSidedProfile(profile)){
    const share=hourlyShare(limits,phase==='after');
    if(recent.writes+writes>share.writes)return 'hourly-write-limit';
    if(recent.totalOs+BigInt(totalOs)>share.totalOs)return 'hourly-dem-limit';
  }
  // A converted Vet replaces a counted slot at its actual debit.
  // Phase 1 splits each hourly limit between the two phases, as its start pace assumes. TP-1 keeps a full limit for each.
  const share=TP1_PROFILE_REVISION===PHASE1_PROFILE_REVISION?hourlyShare(limits,phase==='after'):null;
  const {maxWritesPerHour,maxTotalOsPerHour,limitStarts}=share?{maxWritesPerHour:share.writes,maxTotalOsPerHour:share.totalOs}
    :phase==='before'&&!converted?beforeLimits.get(limits):limits;
  if(waived!=='hourly-write-limit'&&recent.writes+writes>maxWritesPerHour)return 'hourly-write-limit';
  if(waived!=='hourly-dem-limit'&&recent.totalOs+BigInt(totalOs)>BigInt(maxTotalOsPerHour))return 'hourly-dem-limit';
  if(converting===null&&writes===2&&limitStarts){
    // A spent commitment frees a start place. All writes still count, including any outstanding slots.
    const before=hourlyRows(live,at,'before');
    const committed=new Set(before.filter(row=>row.artifactKind==='FinalityCommitmentRecord'&&row.outcome==='spent').map(row=>row.jobId));
    const starts=new Set(before.filter(row=>row.contextSlot||(row.artifactKind==='CompositeVerificationRecord'&&!committed.has(row.jobId))).map(row=>row.jobId));
    starts.delete(jobId);
    if(starts.size>=CONTEXT_START_PLACES)return 'hourly-write-limit';
  }
  return null;
}

// The most JSON a retained authorization examines in one node confirmation. A real executed CREATE of a payment
// record is a few KiB; anything larger is refused before it is checked or appended.
const MAX_RETAINED_CONFIRMATION_BYTES=65_536;
const SETTLEMENT_OUTCOMES=['spent','released','unknown'];
const approvalError=(code,message,details={})=>Object.assign(new Error(message),{code,...details});
const approvalRefusal=(reason)=>approvalError('approval_refused',`seller approval refused this write: ${reason}`,{reason});
const reservationUnavailable=()=>approvalError('approval_reservation_unavailable','no open retained authorization has this id');
const settlementConflict=(outcome)=>approvalError('approval_settlement_conflict',`this authorization is already settled as ${outcome}`,{outcome});
const assertSettlementOutcome=(outcome)=>{if(!SETTLEMENT_OUTCOMES.includes(outcome))throw new TypeError('seller attempt outcome must be spent, released or unknown');};
const withinConfirmationBound=(validity)=>{try{return Buffer.byteLength(JSON.stringify(validity))<=MAX_RETAINED_CONFIRMATION_BYTES;}catch{return false;}};

/** Combine exact manual approval with the seller policy for one seller wallet; returns the wallet's approve(request),
 * with confirm(validity) and settle(request, outcome), and approve.retained for payment-evidence writes (below).
 * Listing writes and manual mode always ask manual. In policy
 * mode the policy decides (policy.decide): an approved write is already sign-authorized; a held write is asked of
 * manual only when its (phase, reason) is in the closed manual table, and the answer goes to the policy's sign gate
 * (policy.authorizeHeld); a refusal because another write's sign line is open on the same wallet nonce rejects
 * approval_refused with reason sign-authorization-open (contention the caller may ask again, after the policy's
 * refusal line). A write after payment whose yes comes after its wallet nonce was taken or a limit was reached, or that
 * waits for a limit manual could not waive, ends undecided: it rejects operator_closing with that reason as its detail, the
 * caller asks again with a new request, and the earlier yes is never used for it. Every other refusal is final (false),
 * manual's own no included. Manual is shown the held request's own bytes
 * (decision.requestBytes); a request that no longer matches them is not asked about and its attempt is released
 * (policy.releaseHeld), as is a hold outside the table. Policy errors reject; a manual answer or sign gate that
 * throws first releases the held attempt (policy.releaseHeld). confirm checks the one policy-approved write in flight
 * at the policy's confirmation gate, and is false for any other approval. At the policy's gate, a repeat of a
 * confirmation whose line is already appended runs the same checks and syncs the ledger again, and is true only for
 * the transaction the line records, so a line whose sync failed can be retried. Through confirm, a repeat after a
 * confirmation that answered true is false, since the write is no longer prepared.
 * approve.approvedCreateRequests reads manual approvals and, in policy mode, policy approvals. A Listing needs a recorded
 * manual answer in policy mode or rejects approval_refused with reason listing-answer-not-recorded before asking.
 * releaseUnsent ends the exact sign lines on caller proof of withholding or non-execution. Manual answers open no sign line.
 * approve.reconcile(included, proof) forwards the inclusion reader and never-signed proof to the deciding policy.
 * approve.retained = {prepare, open, reopen, confirm, settle, revocationGeneration} is the lifecycle of a payment-evidence SettlementEvidence
 * write whose exact bytes the caller retains for replay. The request is one of two kinds, each with exactly its own
 * members: devnet-settlement-evidence-storage-create, or the client payment-evidence adapter's
 * payment-evidence-storage-create (a debit in OS and its CREATE, no stored text). Its authorization is held until
 * settle(binding, outcome) ends it: a replacement, a mismatched or refused confirmation, or another write never releases it, and it never enters the
 * shared prepared slot. A binding is {ledgerId, requestText}, addressed only by its id and exact bytes. In policy
 * mode every authorization has a ledgerId, also one the operator waived: a refusal of a limit or the fee cap that the
 * operator answers yes is run through the policy's sign gate again after the answer, waiving only that reason, and
 * is then a ledger authorization that counts against the budgets and holds its wallet nonce. In manual mode ledgerId is
 * null, and the binding also carries token: one generation of those bytes, kept in this process until settled. A
 * prepare of bytes whose generation is pending or open shares it without asking again; once settled, the same bytes
 * may be prepared again under a new token, and the old token never reaches it.
 * prepare resolves a binding, or rejects with invalid_params (another kind, or a member missing or added), approval_refused (a final policy refusal,
 * another open authorization of the same wallet nonce, a refusal that arose while the operator answered, or a
 * declined manual answer, with its reason) or operator_closing; confirm resolves false for a confirmation the current
 * checks refuse, whatever an earlier one was; reopen, confirm and settle reject with approval_reservation_unavailable
 * for an unknown or settled id, or a binding whose bytes are not its authorization's. revocationGeneration() counts the
 * releases this ledger has started (it moves when settle(binding, 'released') starts, also when that release then fails),
 * so a holder can see synchronously that nothing was withdrawn since it last read; it never throws. */
export function composeSellerApproval({mode,policy,manual}){
  let prepared=null;
  const approve=async(request)=>{
    const previous=prepared;prepared=null;
    if(previous)await policy.settle(previous,'released','replaced');
    const kind=request?.content?.artifactKind,requestBytes=JSON.stringify(request);
    if(mode!=='policy'||kind==='Listing'){
      // A Listing the manual approval answers must be resumable later, which needs its answer recorded: one it keeps no record of is refused unasked.
      if(mode==='policy'&&typeof manual?.approvedCreateRequests!=='function')throw approvalRefusal('listing-answer-not-recorded');
      const copy=JSON.parse(requestBytes);
      if((await manual(copy))!==true||JSON.stringify(request)!==requestBytes)return false;
      if(decisions.has(copy))decisions.set(request,decisions.get(copy));
      freezeRequest(request);return true;
    }
    const decision=await policy.decide(request);
    // Another write holds an open sign line on this wallet nonce: contention, not a refusal of this write's bytes.
    if(decision.outcome==='refused'&&decision.reason==='sign-authorization-open')throw approvalRefusal('sign-authorization-open');
    if(decision.outcome==='refused'&&notNow(kind,decision.reason))throw operatorClosingError(decision.reason);
    let answer=decision.outcome==='approved'?'signed':'refused',held=null;
    if(decision.outcome==='held'){
      // Manual is asked about exactly the bytes the policy held, which the sign line will carry. A request that is
      // no longer those bytes, or a hold outside the manual table, is not asked about: its attempt ends here.
      held=typeof decision.requestBytes==='string'&&JSON.stringify(request)===decision.requestBytes?JSON.parse(decision.requestBytes):null;
      if(!held||!manualReason(held.content?.artifactKind,decision.reason)){await policy.releaseHeld(request,'confirmation-refused');return false;}
      // A shutdown or error that ends the manual answer or its sign gate decides nothing: the attempt is released
      // and the error kept. A sign gate that leaves the write undecided has already ended the attempt.
      let accepted;
      try{accepted=(await manual(held,undefined,{attemptId:decision.attemptId}))===true;answer=await policy.authorizeHeld(request,accepted);}
      catch(error){
        // An operator answer that ended undecided (expired, stopped, or its operation closed) is neither a release nor a decline.
        const reason=error?.code===OPERATOR_CLOSING?'manual-undecided':error?.code==='seller_approval_stopped'?'operator-released':accepted===false?'manual-declined':'sign-authorization-failed';
        await policy.releaseHeld(request,reason).catch(()=>{});
        throw error;
      }
    }
    // The sign line could not be retained: nothing was signed and the attempt is released, so the write is
    // decided again after a pause (before payment a refusal would be final for its artifact).
    if(answer==='unsigned'){
      process.stderr.write(`seller-policy-sign-authorization failed: ${JSON.stringify(sellerDiagnostic('seller_policy_sign_authorization_failed',{jobId:held.content.jobId}))}\n`);
      await policy.pause();
      // A write whose operation closed during the pause (cancelled, compensated, or its revision moved) is not asked again.
      if(currentCreateOperation()?.isOpen()===false)throw operatorClosingError('operation_closed');
      return approve(request);
    }
    if(answer==='signed'){
      if(decisions.has(held))decisions.set(request,decisions.get(held));
      prepared=request;
    }
    return answer==='signed';
  };
  // A rejected confirmation gate leaves the write prepared for a retry.
  approve.confirm=async(validity)=>{
    const current=prepared;
    if(!current||validity===undefined)return false;
    const confirmed=await policy(current,validity);
    if(prepared===current)prepared=null;
    return confirmed;
  };
  approve.expired=request=>decisions.get(request)?.expired()??false;
  approve.settle=(request,outcome)=>{
    if(outcome==='released'&&prepared===request)prepared=null;
    const decision=decisions.get(request);
    if(outcome==='released'&&decision?.expired()){
      if(mode!=='policy'||request.content?.artifactKind==='Listing')return decision.expiry ??= decision.recordExpiry();
      return policy.settle(request,outcome,'approval-expired');
    }
    return policy.settle(request,outcome);
  };
  approve.retained=composeRetainedApproval({mode,policy,manual});
  // A Listing is always the manual approval's, so in policy mode its recorded request is in the manual approval's ledger.
  const deciders=[...new Set(mode==='policy'?[policy,manual]:[manual])];
  const reading=deciders.filter(decider=>typeof decider?.approvedCreateRequests==='function');
  if(reading.length>0)approve.approvedCreateRequests=async(scope)=>{
    // Compare the saved lines before projection as well as each reader's view of pending attempts.
    const saved=scope?.writesTo!==undefined&&reading.length>1?reading.map(()=>[]):null;
    const lists=await Promise.all(reading.map((decider,i)=>saved?decider.approvedCreateRequests(scope,saved[i]):decider.approvedCreateRequests(scope)));
    if(lists.includes(null))return null;
    if(saved&&lists.every((list,i)=>isDeepStrictEqual(saved[i],saved[0])&&isDeepStrictEqual(list,lists[0])))return lists[0];
    return lists.flat();
  };
  const signing=mode==='policy'?policy:manual;
  if(signing?.filingApprovals)approve.filingApprovals=signing.filingApprovals;
  if(typeof signing?.releaseUnsent==='function')approve.releaseUnsent=signing.releaseUnsent;
  if(mode==='policy'&&typeof policy?.reconcile==='function')approve.reconcile=policy.reconcile;
  return approve;
}

// The retained lifecycle of composeSellerApproval. It never touches the shared prepared slot, so no other approval
// can release what it holds. Policy authorizations are the ledger's. An authorization the operator gave alone is one
// generation of its exact bytes, named by an opaque token that only this process holds: copied text alone names none.
function composeRetainedApproval({mode,policy,manual}){
  // The pending or open generation of each exact request text, and every generation a token was handed out for (with
  // its outcome once settled, for as long as its holder keeps the token).
  const manualByText=new Map(),manualGenerations=new WeakMap();
  // The releases settle has started, counted before its first await.
  let revocations=0;
  const approveManually=(request,requestText)=>{
    const current=manualByText.get(requestText);
    if(current)return current.answer;
    const generation={requestText,token:Object.freeze({}),outcome:null};
    manualByText.set(requestText,generation);
    generation.answer=(async()=>{
      try{if((await manual(JSON.parse(requestText)))!==true||JSON.stringify(request)!==requestText)throw approvalRefusal('manual-declined');}
      catch(error){manualByText.delete(requestText);throw error;}
      freezeRequest(request);manualGenerations.set(generation.token,generation);
      return{ledgerId:null,requestText,token:generation.token};
    })();
    return generation.answer;
  };
  const exactBinding=(binding)=>{
    if(!binding||typeof binding!=='object'||typeof binding.requestText!=='string'||(binding.ledgerId!==null&&typeof binding.ledgerId!=='string'))throw approvalError('invalid_params','a retained binding is {ledgerId, requestText}');
    return binding;
  };
  // The generation a manual binding's token names, for exactly its bytes.
  const manualGeneration=({requestText,token})=>{
    const generation=manualGenerations.get(token);
    if(generation?.requestText!==requestText)throw reservationUnavailable();
    return generation;
  };
  // The one pending manual answer to a waivable policy refusal of each exact request text; every caller of it then
  // runs the policy's gate itself.
  const waiverPrompts=new Map();
  // The operator's answer is linked to the refusal of the caller that asked, by its waiverId; a caller that shares the
  // prompt leaves its own refusal unanswered, which counts nothing.
  const askWaiver=(request,requestText,waiverId)=>{
    const pending=waiverPrompts.get(requestText);
    if(pending)return pending;
    const answer=(async()=>(await manual(JSON.parse(requestText),undefined,{waiverId}))===true&&JSON.stringify(request)===requestText)().finally(()=>{waiverPrompts.delete(requestText);});
    waiverPrompts.set(requestText,answer);
    return answer;
  };
  return Object.freeze({
    // Manual mode: the operator alone, one generation. Policy mode: the policy's own authorization; for a definite
    // refusal the operator may waive, the operator is asked and the policy gate then runs again for that waiver, so a
    // waived write is a ledger authorization (with a ledgerId) like any other, never a manual generation.
    prepare:async(request)=>{
      if(!isPaymentEvidence(request))throw approvalError('invalid_params','retained approval is for payment-evidence SettlementEvidence writes only');
      const requestText=JSON.stringify(request);
      if(mode!=='policy')return approveManually(request,requestText);
      const decision=await policy.authorizeRetained(request);
      if(!decision.waiver)return decision;
      if(!await askWaiver(request,requestText,decision.waiverId))throw approvalRefusal('manual-declined');
      return policy.authorizeRetainedWaived(decision.waiver);
    },
    open:async(requestText)=>{
      const policyHeld=mode==='policy'?await policy.openRetained(requestText):null,generation=manualByText.get(requestText);
      return policyHeld??(generation&&manualGenerations.has(generation.token)?{ledgerId:null,requestText,token:generation.token}:null);
    },
    reopen:(ledgerId)=>policy.reopenRetained(ledgerId),
    confirm:async(binding,validity)=>{
      const{ledgerId,requestText}=exactBinding(binding);
      if(ledgerId!==null)return policy.confirmRetained(ledgerId,validity,requestText);
      if(manualGeneration(binding).outcome!==null)throw reservationUnavailable();
      return policy.confirmManualRetained(requestText,validity);
    },
    settle:async(binding,outcome,reason)=>{
      if(outcome==='released')revocations+=1;
      const{ledgerId,requestText}=exactBinding(binding);
      if(ledgerId!==null)return policy.settleById(ledgerId,outcome,reason,requestText);
      assertSettlementOutcome(outcome);
      const generation=manualGeneration(binding);
      if(outcome==='unknown'&&generation.outcome!==null)throw reservationUnavailable();
      if(outcome==='unknown'||generation.outcome===outcome)return;
      if(generation.outcome!==null)throw settlementConflict(generation.outcome);
      generation.outcome=outcome;manualByText.delete(requestText);
    },
    revocationGeneration:()=>revocations,
  });
}

// How long a policy decision waits between reads of an approval ledger that cannot be read.
const SELLER_LEDGER_RETRY_MS=5_000;
const LEDGER_STOPPED='seller policy stopped while its approval ledger could not be read; nothing was decided, written or signed';
const APPROVAL_STOPPED='seller approval stopped (operator close): this write is not approved, and nothing more is written for it';
const stoppedError=(message)=>Object.assign(new Error(message),{code:'seller_approval_stopped'});

// A shutdown that ends a manual approval does not decide it: the approval
// throws this code, records no evidence line, and the wallet signs nothing.
export const OPERATOR_CLOSING='operator_closing';
const closingError=()=>Object.assign(new Error('the operator is closing: this seller approval was not decided, nothing was signed, and the next start asks again'),{code:OPERATOR_CLOSING});
/** Returns the OPERATOR_CLOSING error of an approval that ends undecided, with `detail` (why it ended) and `cause` when given. */
export const operatorClosingError=(detail,cause)=>Object.assign(closingError(),detail===undefined?{}:{detail},cause===undefined?{}:{cause});
// A manual approval ended by its close signal (the seller's stop signal, or this approver's stop()) ends undecided as a stop,
// whichever of the approver and the channel sees that stop first.
const stoppedClosingError=()=>operatorClosingError('stopped');

/** Create exact manual approval, or bounded seller policy approval with durable attempts and sign reservations.
 * An absent sellerApproval is policy mode with SELLER_POLICY_DEFAULTS, so it needs the policy context too.
 * Manual mode: approve(request, undefined, {attemptId}) asks authorize (or, without it, the interactive terminal through
 * askTerminalApproval) and records the answer; an ask that `signal` (the seller's stop signal, or a function returning it)
 * or stop() ends rejects operator_closing with detail `stopped`. {waiverId} instead names a policy refusal that a yes may
 * waive: the answer is recorded only while that refusal is unanswered in the ledger, for the same bytes; otherwise it is
 * false and writes nothing. A malformed waiverId, or one beside an attemptId, is false without asking.
 * Policy mode: an optional policy.testnetListingAdmission({jobId,listingPin,requestBytes,approvalHash,phase,signal}), read
 * at each decision, lifts the two pre-payment holds of a Vet record or finality commitment only when it answers
 * {disposition:'admitted'} for exactly that request, at phase 'sign-refusal' and 'sign-reread' before the sign line and
 * 'confirmation' before the confirmation line; its error keeps the hold before signing and rejects the confirmation.
 * decide(request) resolves {outcome:'approved'|'held'|'refused', reason, attemptId} (a hold also carries
 * requestBytes, the exact bytes its attempt and any sign line keep), and rejects with
 * code seller_approval_pending while the same request's held attempt waits for its manual answer, or while a sign
 * line it could not retain is not yet released; prepare(request) resolves its approval as a boolean and opens no
 * attempt (a hold is logged as a refusal). A write after payment that two limits refuse is 'refused' with the second
 * one's reason, not held, since a yes waives only one: it is asked about once the second has room, and stderr says once
 * what it waits for. authorizeHeld(request, accepted) ends a held attempt at the sign gate
 * ('signed', 'refused', or 'unsigned' when its sign line could not be retained and the ledger shows it released); for a
 * write after payment it rejects operator_closing when a yes comes after the wallet nonce was taken or a limit was reached;
 * releaseHeld ends it unanswered, also after stop(); approve(request, validity) is the confirmation gate;
 * settle(request, outcome) completes a reservation, also after stop(); reconcile(included, proof) spends unresolved ones when the
 * retained CREATE reader proves inclusion, ends an open session line that proof(line, ledgerPath, ledgerRows) (createNeverSignedProof) shows was
 * never signed or can never run, also later at the sign gate of a write on the same wallet nonce, and otherwise labels them held, with
 * openBecause saying why the proof does not hold, or that the ledger could not be written; stop() ends
 * waits, pending manual answers and purchase resolver and issuance waits, with nothing decided, and resolves once
 * what they left unsigned is released; when a release fails it rejects with the first failure after trying the
 * rest, and a later stop() retries what is still held. What a request holds is forgotten only once the ledger shows
 * it ended, so a release whose append failed can be repeated. A manual answer for a held attempt is recorded only
 * while that attempt is open, unsigned and not yet answered in its ledger, for the same bytes; otherwise it is false and writes
 * nothing. Purchase resolver and policy input errors reject with nothing decided or written; an unreadable ledger is
 * waited for until stop().
 * approvedCreateRequests({seller, address, sourceBinding}) reads recorded manual approvals without an expiry line and policy sign lines,
 * including Listings, without locks or writes. Each has {request, approvalHash}, confirmed for confirmation or spend,
 * and neverRuns for proven non-execution with referenceBlock when the approval names one.
 * With {writesTo, asked} it reads all decisions as {request, approvalHash, approved}, including null requests for missing bytes.
 * It returns null for an empty ledger or an asked address absent from the ledger.
 * If the ledger contains only unanswered, unreserved questions for other Vet addresses, even a question that can still
 * be approved returns as approved: false for this lookup and says nothing about approval at its own address.
 * Retained payment-evidence authorizations (composeSellerApproval's approve.retained) are sign lines marked
 * retained:true, held by ledger id until settleById: authorizeRetained(request) resolves {ledgerId, requestText} (the
 * open one for exactly these bytes, else a new marked sign line), or {waiver} for a refusal manual approval may waive,
 * (after one refusal line carrying a waiverId, returned beside the waiver; the operator's answer is the manual line that
 * names that waiverId and counts nothing, any other manual line is a write),
 * which authorizeRetainedWaived(waiver) gates again after the operator's yes, waiving only that reason, and resolves as
 * authorizeRetained does or rejects approval_refused; openRetained(requestText) recovers one by its exact bytes; reopenRetained(ledgerId) rebuilds its frozen request;
 * confirmRetained(ledgerId, validity, requestText) reruns every current check on each call and links one confirmation
 * line; confirmManualRetained(requestText, validity) runs the same checks for an operator-only decision;
 * settleById(ledgerId, outcome, reason, requestText) completes it once, also after stop(). Each ledger operation takes
 * the policy lock once and reads the ledger afresh, cutting a torn context tail first; none releases an authorization
 * except settleById, and an unreadable ledger rejects with its own error. An unmarked sign line is a session write's,
 * from whichever process and however long ago: authorizeRetained refuses its wallet nonce as sign-authorization-open,
 * and the other operations treat its id as unavailable. It throws when created if the ledger's directory and that
 * directory's parent are both missing, so such a path is refused before the operator is asked. Other unwritable
 * paths, such as a parent that is a regular file, fail at the first write. */
export function createExactOperatorApproval({maxTotalOs,evidencePath,authorize,sellerApproval,policy,sellerNotice=()=>null,signal=null,now=()=>Date.now(),ledgerRetryMs=SELLER_LEDGER_RETRY_MS}){
  if(!OS.test(maxTotalOs??'')||BigInt(maxTotalOs)<=0n)throw new TypeError('maxTotalOs must be a positive canonical OS string');
  if(signal!==null&&!(signal instanceof AbortSignal)&&typeof signal!=='function')throw new TypeError('seller approval signal must be an AbortSignal or a function returning one');
  assertApprovalLedgerDirectoryCreatable(evidencePath);
  // Keep the seller's original directory lock across reads, even if a later start takes the same directory.
  const sellerLock=sellerLockProof(dirname(resolve(evidencePath)));
  const askSignal=()=>{const current=typeof signal==='function'?signal():signal;if(current!==null&&!(current instanceof AbortSignal))throw new TypeError('seller approval signal must be an AbortSignal');return current;};
  const settings=sellerApprovalSettings(sellerApproval),policyMode=settings.mode==='policy';
  if(policyMode&&(!policy||typeof policy.resolvePurchase!=='function'||typeof policy.listingPin!=='function'||!policy.sourceBinding||!/^0x[0-9a-f]{64}$/.test(policy.address??'')||policy.seller!==`did:demos:agent:${policy.address.slice(2)}`))throw new TypeError('seller policy requires exact operator-owned purchase and source context');
  if(policyMode)sellerPurchaseSource(policy.purchaseSource);
  // One record per request object this process decided: its exact bytes, its held attempt (attemptId and hold
  // reason), the ids of its sign line once appended (signIds) and once retained (reservation). A record is
  // forgotten only once the ledger shows what it holds ended (endRecord, completeReservation). open: the attempt
  // and reservation ids this process still owns (reconcile keeps them unless inclusion proves them spent).
  const network=rememberNetwork();
  const records=new Map(),open=new Set();
  const STOPPED=Symbol('stopped');
  let stopped=false,idle=null;const pauses=new Set(),flights=new Set(),halt=new AbortController();
  const live=()=>{if(stopped)throw stoppedError(APPROVAL_STOPPED);network.assertWrite();};
  const fly=(flight)=>{
    const forget=()=>{flights.delete(flight);};
    flights.add(flight);flight.then(forget,forget);
    return flight;
  };
  // Injected code awaited inside a flight (the purchase resolver, issuance) ends when stop() aborts: its wait
  // rejects with nothing decided or written, so stop() never waits on it.
  const untilStopped=(work)=>new Promise((done,fail)=>{
    if(halt.signal.aborted)return fail(stoppedError(APPROVAL_STOPPED));
    const stop=()=>fail(stoppedError(APPROVAL_STOPPED));halt.signal.addEventListener('abort',stop,{once:true});
    Promise.resolve().then(work).then(done,fail).finally(()=>halt.signal.removeEventListener('abort',stop));
  });
  const checked=policyMode?Object.create(policy,{resolvePurchase:{value:(jobId)=>untilStopped(()=>policy.resolvePurchase(jobId))}}):policy;
  const track=(work)=>stopped?Promise.reject(stoppedError(APPROVAL_STOPPED)):fly(work());
  const locked=(work)=>track(()=>serializedPolicy(evidencePath,async()=>{live();return work();}));
  const pause=()=>new Promise((done,fail)=>{
    if(stopped)return fail(stoppedError(LEDGER_STOPPED));
    const entry={fail,timer:setTimeout(()=>{pauses.delete(entry);done();},ledgerRetryMs)};pauses.add(entry);
  });
  // An unreadable ledger holds the write, unsigned and not refused, until a fresh decision is possible.
  const readableLedger=async(request)=>{
    for(let waited=0;;waited++){
      live();
      // A context line a crash tore is cut here too, under the same lock its own repair needs (cold F3).
      try{await cutTornContextLine(evidencePath);const snapshot=await readPolicyLedger(evidencePath);live();return snapshot;}
      catch(error){
        if(stopped)throw stoppedError(LEDGER_STOPPED);
        if(error?.message==='network_profile_mismatch'||error?.code==='network_profile_mismatch'||error?.code==='rig_profile_invalid')throw error;
        if(waited%Math.max(1,Math.ceil(60_000/ledgerRetryMs))===0)process.stderr.write(`seller-policy-ledger unreadable: ${JSON.stringify(sellerDiagnostic('seller_policy_ledger_unreadable',{jobId:request?.content?.jobId,ledgerLine:error?.ledgerLine}))}\n`);
        await pause();
      }
    }
  };
  const declaredOs=(request)=>{const total=request?.content?.debit?.totalOs;return typeof total==='string'&&OS.test(total)?BigInt(total):null;};
  // Every check before a sign line, on one ledger snapshot read under the policy lock: the operator maximum, the
  // policy (its fee cap at the declared total), no open sign authority for this wallet nonce, then the fee cap and
  // the limits. waiver: the reason a held attempt recorded and its manual yes waives: before payment the
  // seller-records holds, after payment exactly that one cap or limit. Resolves null when the write may be signed,
  // else a reason; a manual-table reason only when nothing else refuses.
  const signRefusal=async(copy,snapshot,waiver=null)=>{
    const c=copy?.content,total=declaredOs(copy);
    if(total!==null&&total>BigInt(maxTotalOs))return 'operator-fee-budget';
    const reason=await policyRefusal(copy,checked,total===null?settings:{...settings,maxWriteTotalOs:total.toString()},{held:HOLD_REASONS.has(waiver)});
    live();
    if(reason&&!HOLD_REASONS.has(reason))return reason;
    if(await numberTaken(snapshot,c))return 'sign-authorization-open';
    return limitRefusal(copy,snapshot,waiver)??reason;
  };
  const budgetLimit=(copy,snapshot,waived)=>budgetRefusal({jobId:copy.content.jobId,totalOs:declaredOs(copy),at:clock(),limits:settings,writes:1,snapshot,
    converting:copy.content,waived,profile:budgetProfile(policy,copy.content.jobId,policy.vetMode)});
  // Only the limit named by the waiver is set aside.
  const limitRefusal=(copy,snapshot,waived)=>waived!=='write-fee-cap'&&declaredOs(copy)>BigInt(settings.maxWriteTotalOs)?'write-fee-cap':budgetLimit(copy,snapshot,waived);
  // What each paid write that is not signed for now waits for (by job and kind): waitsTold has the last reason, until the write no longer
  // waits, and toldWaits every reason the operator was told, so that each is told once by this process.
  const waitsTold=new Map(),toldWaits=new Map(),waitOf=(c)=>`${c?.jobId} ${c?.artifactKind}`;
  const clearWaits=(c)=>{waitsTold.delete(waitOf(c));};
  const tellNotNow=(c,reason)=>{
    const key=waitOf(c),seen=toldWaits.get(key)??new Set();
    waitsTold.set(key,reason);
    if(seen.has(reason))return;
    seen.add(reason);toldWaits.set(key,seen);
    process.stderr.write(`seller-policy-held-write not signed for now: ${JSON.stringify({reason,jobId:c.jobId,artifactKind:c.artifactKind})}\n`);
  };
  // The pinned testnet's exception to the two pre-payment holds: with policy.testnetListingAdmission set, a Vet record or
  // finality commitment the policy holds only for 'seller-record-missing' or 'cancellation-unknown' is not held when the
  // admission for exactly these bytes, this job and the policy's Listing pin answers 'admitted'. Any other answer keeps the
  // reason. An admission error keeps it at the sign phases and rejects at 'confirmation', so nothing is broadcast.
  const testnetWaiver=async(copy,bytes,reason,phase)=>{
    const admission=policyMode?policy.testnetListingAdmission:undefined;
    if(!HOLD_REASONS.has(reason)||typeof admission!=='function'||!BEFORE_PAYMENT.has(copy?.content?.artifactKind))return reason;
    const jobId=copy.content.jobId,listingPin=policy.listingPin(),approvalHash=sha(bytes);
    let answer;
    try{answer=await admission({jobId,listingPin,requestBytes:bytes,approvalHash,phase,signal:halt.signal});}
    catch(error){if(phase==='confirmation')throw error;return reason;}
    live();
    return answer?.disposition==='admitted'&&answer.jobId===jobId&&answer.approvalHash===approvalHash&&same(answer.listingPin,listingPin)?null:reason;
  };
  // Ledger lines need a nonnegative integer time; a clock without one decides nothing.
  const clock=()=>{const at=now();if(!Number.isSafeInteger(at)||at<0)throw new RangeError('seller approval time must be a nonnegative safe integer');return at;};
  // The end of the sign gate: purchase authority reread after the last ledger await, and the request still the
  // exact bytes checked. Resolves null when the write may be signed, else the refusal.
  const reread=async(request,record)=>{
    const reason=await stillAuthorizedToSign(JSON.parse(record.bytes),checked,HOLD_REASONS.has(record.reason));
    live();
    return reason??(JSON.stringify(request)===record.bytes?null:'request-changed');
  };
  // A reopen decides the very same debit again. Count its reservation once in the decision and keep it open
  // throughout the ask. It cannot authorize a signature: only appendSign's new-line path links a key.
  function resumeLine(request,snapshot){
    if(currentCreateOperation()?.operationClass!=='job-resume')return null;
    const operationId=announcedOperation(request),line=openHolder(snapshot.rows,request.content);
    if(!operationId||!line?.walletAsked||line.retained||line.closingBlock||line.operationId!==operationId
      ||signLineOfThisProcess(line.reservationId)||JSON.stringify(line.request)!==JSON.stringify(request))return null;
    snapshot.rows=snapshot.rows.filter(row=>row!==line&&(!line.attemptId||row.attemptId!==line.attemptId));
    return line;
  }
  // The only writer of sign lines: the exact bytes frozen, then one synchronous, synced sign line. Its ids are kept
  // on the record before the append; when the line cannot be retained it rejects, after ending whichever of its sign
  // line or attempt the ledger has open (endRecord). A record whose end could not be appended stays, so a later
  // release (releaseHeld, settle, stop) ends it. A line that names its operation is linked to the wallet's request, so
  // the wallet's key is called only after the line is saved as asked: synchronously, in the wallet's own run, and only
  // while this record still holds the open line. That line names the transaction's numbers when it has both and its
  // account number is the approved one; the wallet's content check refuses any other.
  const appendSign=async(request,record,line)=>{
    freezeRequest(request);
    if(line){
      if(record.attemptId)await endRecord(request,record,'wallet-released');
      records.set(request,{bytes:record.bytes,reason:record.reason,reservation:lineIds(line),reopening:true});
      return;
    }
    const ids={reservationId:randomUUID(),approvalHash:sha(record.bytes),...(record.attemptId?{attemptId:record.attemptId}:{})},operationId=announcedOperation(request);
    record.signIds=ids;records.set(request,record);
    if(operationId!==null)linkSignLine(request,ids.reservationId,({nonce,referenceBlock})=>{
      if(records.get(request)!==record||record.reservation!==ids)throw new Error('seller policy reservation is unavailable');
      const named=count(nonce)&&nonce===request.content.nonce&&count(referenceBlock)?{nonce,referenceBlock}:null;
      record.walletAsked=true;
      appendApprovalLedgerLine(evidencePath,{format:ASKED_FORMAT,reservationId:ids.reservationId,approvalHash:ids.approvalHash,...named,recordedAt:clock()});
      return named;
    });
    try{
      const recordedAt=clock();
      decisions.set(request,decisionWindow(clock,recordedAt));
      const vet=operationId!==null&&record.attemptId&&request.content.artifactKind==='CompositeVerificationRecord';
      appendApprovalLedgerLine(evidencePath,{format:SIGN_FORMAT,...ids,...(operationId===null?{}:{operationId}),...(vet?{vetAskVersion:1}:{}),requestBytes:record.bytes,totalOs:JSON.parse(record.bytes).content.debit.totalOs,recordedAt});
    }
    catch(error){await endRecord(request,record,'sign-authorization-failed').catch(()=>{});throw error;}
    record.reservation=ids;open.add(ids.reservationId);
  };
  const appendAttempt=(row)=>appendApprovalLedgerLine(evidencePath,{format:ATTEMPT_FORMAT,...row});
  // Whether a waivable refusal still waits for its one manual answer, for these exact bytes.
  const waiverOpen=(snapshot,waiverId,approvalHash)=>{const waiver=snapshot.waivers.get(waiverId);return waiver?.answered===false&&waiver.approvalHash===approvalHash;};
  // Whether a held attempt is still open with no sign line, for these exact bytes: the only state a line for it
  // (its release or manual answer) may be appended to.
  const heldOpen=(snapshot,attemptId,approvalHash)=>{const attempt=snapshot.attempts.get(attemptId);return attempt?.outcome===null&&!attempt.reservation&&attempt.approvalHash===approvalHash;};
  // A held attempt takes one manual answer, yes or no: it is open for that answer until a line for it exists.
  const awaitingAnswer=(snapshot,attemptId,approvalHash)=>heldOpen(snapshot,attemptId,approvalHash)&&!snapshot.attempts.get(attemptId).answered;
  // Ends what an unsigned record holds open on the ledger (snapshot, or a fresh read): the sign line it appended
  // (signIds) while still open, else its held attempt while open and unsigned for these bytes. The record is
  // forgotten only after that line is appended, or when the ledger shows nothing of it open.
  const endRecord=async(request,record,reason,snapshot=null)=>{
    const{rows,attempts}=snapshot??await readPolicyLedger(evidencePath),why=RELEASE_REASONS.has(reason)?reason:'wallet-released';
    const sign=record.signIds&&rows.find(row=>row.signAuthorized&&row.reservationId===record.signIds.reservationId&&row.outcome===null);
    if(sign)return completeReservation(request,record,sign,'released',why,record.signIds);
    if(heldOpen({attempts},record.attemptId,sha(record.bytes)))appendAttempt({attemptId:record.attemptId,approvalHash:sha(record.bytes),outcome:'released',reason:why,recordedAt:clock()});
    open.delete(record.attemptId);records.delete(request);
  };
  const pendingError=()=>Object.assign(new Error('this seller write is already held, for its manual answer or the release of a sign line that could not be retained; nothing more is decided for it until that ends'),{code:'seller_approval_pending'});
  // The open sign line of this wallet nonce, if any: one sign authority exists per transaction identity.
  const openHolder=(rows,c)=>rows.find(row=>row.signAuthorized&&row.outcome===null&&row.request?.content?.wallet===c.wallet&&row.request.content.nonce===c.nonce);
  // The open lines whose key was asked for a write of the same record at another nonce.
  const askedElsewhere=(rows,c)=>rows.filter(row=>row.signAuthorized&&row.walletAsked&&!row.retained&&row.outcome===null&&row.request?.content?.wallet===c.wallet&&row.request.content.logicalAddress===c.logicalAddress&&row.request.content.nonce!==c.nonce);
  // The proof that an open session line was never signed or can never run (createNeverSignedProof), once reconcile was given one.
  let neverSigned=null;
  const openLinesTold=new Set();
  // What the operator reads of a line: `says` in plain words after the entry, its order and its account number, then the same as JSON.
  const tellLine=(what,row,reason,says)=>process.stderr.write(`seller-policy-sign-line ${what}: ${says===null?'':`entry ${row.reservationId}, the ${row.artifactKind} of ${row.jobId===null?'no order':`order ${row.jobId}`}, account number ${row.request.content.nonce}: ${says} `}${JSON.stringify({reason,jobId:row.jobId,artifactKind:row.artifactKind,reservationId:row.reservationId})}\n`);
  // Tells the operator of an open line once for each reason and each block `until` which it must wait. Returns the reason.
  const tellOpen=(row,reason,says=null,until=null)=>{
    const told=`${row.reservationId} ${reason} ${until}`;
    if(!openLinesTold.has(told)){openLinesTold.add(told);tellLine('stays open',row,reason,says);}
    return reason;
  };
  // Runs `append`, which saves what is proven of an open line. Resolves null, else why the line stays open: a line whose end is not
  // saved has not ended.
  const saveProven=(row,append)=>{
    try{append();return null;}
    catch(error){return tellOpen(row,'ledger-unwritable',`the approval ledger could not be written${typeof error?.code==='string'?` (${error.code})`:''}, so what is proven of it is not saved. It is held and nothing is signed again for it. The job's next active read, startup and another write needing this number check again.`);}
  };
  // Ends an open session line on that proof, in the ledger and in `snapshot`, under the policy lock. Resolves
  // null when it ended, undefined when there is no proof to ask for this row, else why the line stays open. A line of this process
  // is ordinary contention and is not reported. A closing block the proof read is saved first; the line then stays open until the
  // chain is proven from that saved block.
  const endNeverSigned=async(snapshot,row)=>{
    if(neverSigned===null||row.signAuthorized!==true||row.retained)return undefined;
    const answer=clock()<row.recordedAt?'clock-before-line':await untilStopped(()=>neverSigned(row,evidencePath,snapshot.rows));
    live();
    const{outcome=null,reason,says=null,until=null,closingBlock=null,numberUsed=false,sent=false}=answer===null?{outcome:'released',reason:'never-signed'}:typeof answer==='string'?{reason:answer}:answer;
    if(closingBlock!==null&&(!row.walletAsked||row.referenceBlock===null||!advancesClosingBlock(row,closingBlock)))return 'chain-unproven';
    const unsaved=saveProven(row,()=>{
      if(closingBlock!==null)appendApprovalLedgerLine(evidencePath,{format:CLOSED_FORMAT,reservationId:row.reservationId,approvalHash:row.approvalHash,closingBlock,recordedAt:clock()});
      if(outcome!==null)Object.assign(row,{completedAt:appendCompletion(row,outcome,reason,lineIds(row)),outcome,numberUsed});
    });
    if(unsaved!==null)return unsaved;
    if(outcome!==null){
      if(row.attemptId)snapshot.attempts.get(row.attemptId).outcome=outcome;
      // A line this process handed over is held by nothing of it any more.
      open.delete(row.reservationId);
      for(const[request,record]of records)if(record.reservation?.reservationId===row.reservationId)records.delete(request);
      if(says!==null)tellLine('ended',row,reason,says);
      return null;
    }
    if(closingBlock!==null)row.closingBlock=closingBlock;
    row.sent=sent;
    return reason==='writer-running'?reason:tellOpen(row,reason,says,until);
  };
  const lineIds=(row)=>({reservationId:row.reservationId,approvalHash:row.approvalHash,...(row.attemptId?{attemptId:row.attemptId}:{})});
  // Whether another write's sign line still holds this wallet nonce, after ending each one that is proven over; a nonce the proof
  // shows used is taken all the same. A line whose key was asked holds its record at every other nonce too, and so does one that ends
  // now because the chain shows its write. A transaction the wallet sent is judged by its own hash, not here.
  const numberTaken=async(snapshot,c)=>{
    for(let row=openHolder(snapshot.rows,c);row;row=openHolder(snapshot.rows,c))if(await endNeverSigned(snapshot,row)!==null||row.numberUsed)return true;
    for(const row of askedElsewhere(snapshot.rows,c))if(await endNeverSigned(snapshot,row)===null?row.outcome==='spent':!row.sent)return true;
    return false;
  };
  const appendRefusal=(bytes,copy,reason,attemptId=null,marker={})=>appendApprovalLedgerLine(evidencePath,{format:EVIDENCE_FORMAT,approvalHash:sha(bytes),requestBytes:bytes,method:copy?.method??null,address:copy?.address??null,totalOs:declaredOs(copy)?.toString()??null,
    decision:'rejected',approvalMode:'policy',policyReason:reason,...(attemptId?{attemptId}:{}),...marker,recordedAt:clock()});
  // decide: the policy's answer for one exact write. A refusal and a hold are logged; only a hold in the manual
  // table opens an attempt (unless attempt is false), which counts its declared debit until it ends.
  const decide=(request,{attempt=true}={})=>locked(async()=>{
    const previous=records.get(request);
    if(previous&&!previous.reservation&&(previous.attemptId||previous.signIds))throw pendingError();
    const bytes=JSON.stringify(request),copy=JSON.parse(bytes),snapshot=await readableLedger(copy);
    const record={bytes,attemptId:null,reason:null,reservation:null},line=resumeLine(request,snapshot);
    const reason=await testnetWaiver(copy,bytes,await signRefusal(copy,snapshot),'sign-refusal')
      ??await testnetWaiver(copy,bytes,await reread(request,record),'sign-reread');
    if(reason===null){clearWaits(copy?.content);await appendSign(request,record,line);return{outcome:'approved'};}
    const kind=copy?.content?.artifactKind,attemptId=attempt&&manualReason(kind,reason)?randomUUID():null;
    // A yes waives one limit. While another one has no room it could not be used, so nobody is asked yet: the operator is
    // told, and the refusal logged, once for each thing the write waits for.
    const full=attemptId&&paymentPhase(kind)==='after'?limitRefusal(copy,snapshot,reason):null;
    if(full){
      if(waitsTold.get(waitOf(copy.content))!==full){appendRefusal(bytes,copy,full);tellNotNow(copy.content,full);}
      return{outcome:'refused',reason:full,attemptId:null};
    }
    if(!attemptId&&((paymentPhase(kind)==='before'&&HOURLY_LIMITS.has(reason))||(AFTER_PAYMENT.has(kind)&&(reason==='operator-fee-budget'||reason==='sign-authorization-open')))){
      if(waitsTold.get(waitOf(copy.content))!==reason){appendRefusal(bytes,copy,reason);tellNotNow(copy.content,reason);}
      return{outcome:'refused',reason,attemptId:null};
    }
    clearWaits(copy?.content);
    appendRefusal(bytes,copy,reason,attemptId,line&&attemptId?{resumeOf:line.reservationId}:{});
    if(attemptId){records.set(request,{...record,attemptId,reason});open.add(attemptId);}
    return attemptId?{outcome:'held',reason,attemptId,requestBytes:bytes}:{outcome:'refused',reason,attemptId};
  });
  // The sign gate for a held attempt's manual answer: only its recorded reason is waived; every other check runs
  // again (the attempt's own hold no longer counts against its limits). A yes that comes too late, because the wallet nonce was
  // taken or a limit was reached meanwhile, is used up with its attempt: the write is decided again, never signed on it.
  const authorizeHeld=(request,accepted)=>locked(async()=>{
    const record=records.get(request);
    if(!record?.attemptId||record.reservation)return 'refused';
    if(accepted!==true){await endRecord(request,record,'manual-declined');return 'refused';}
    const snapshot=await readableLedger(request),attempt=snapshot.attempts.get(record.attemptId);
    if(attempt?.outcome!==null||attempt.reservation){await endRecord(request,record,'confirmation-refused',snapshot);return 'refused';}
    snapshot.rows=snapshot.rows.filter(row=>row.attemptId!==record.attemptId);
    const line=resumeLine(request,snapshot);
    if(attempt.resumeOf&&line?.reservationId!==attempt.resumeOf){await endRecord(request,record,'confirmation-refused',snapshot);return 'refused';}
    const copy=JSON.parse(record.bytes),reason=await signRefusal(copy,snapshot,record.reason)??await reread(request,record);
    if(reason){
      await endRecord(request,record,'confirmation-refused',snapshot);
      if(!notNow(copy.content.artifactKind,reason))return 'refused';
      tellNotNow(copy.content,reason);
      throw operatorClosingError(reason);
    }
    // 'unsigned' only when the ledger shows the failed sign line or attempt ended (its record forgotten).
    try{await appendSign(request,record,line);}catch(error){if(stopped||records.has(request))throw error;return 'unsigned';}
    return 'signed';
  });
  // The confirmation gate: the node's executed CREATE of exactly this request within the operator maximum, its own
  // open sign line and purchase authority reread before confirmation. Bytes given to the node for a check keep
  // the reservation through every continuation until inclusion or proven non-execution.
  const confirm=(request,validity)=>locked(async()=>{
    const record=records.get(request),ids=record?.reservation;
    if(!ids)return false;
    const copy=JSON.parse(record.bytes),row=await openSignLine(record);
    const checks=await confirmationChecks(copy,validity,HOLD_REASONS.has(record.reason));
    checks.reason=await testnetWaiver(copy,record.bytes,checks.reason,'confirmation');
    // A line already appended for this request: its file sync may have failed, so a repeat syncs it again and
    // appends nothing. A repeat the checks refuse, or one whose executed transaction is not the recorded one, is
    // false and leaves the line and the reservation as they are. A node answer without a hash is recorded and
    // repeated as no hash; a hash that is present but malformed or different is refused.
    if(row.confirmed!==null){
      if(checks.reason)return false;
      const executed=executedTransaction(validity),answered=validity.response.data.transaction.hash;
      if((executed.hash===null&&answered!=null)||executed.hash!==row.confirmation?.hash||!same(executed.content,row.confirmation.content))return false;
      syncContextLedger(evidencePath);
      return true;
    }
    if(checks.reason&&row.walletAsked)return false;
    if(checks.reason){completeReservation(request,record,row,'released',checks.reason==='confirmation-mismatch'?checks.reason:'confirmation-refused');return false;}
    appendConfirmation(record.bytes,copy,ids,validity,checks,record);
    return true;
  });
  // Every check a confirmation passes before a line is appended, with the policy lock already held: the node's
  // executed CREATE of exactly this request, the operator maximum on the counted total, and (in policy mode) fresh
  // purchase authority. reason is null when all pass, else the refusal; confirmed is null for a confirmation that
  // is not this request's.
  const confirmationChecks=async(copy,validity,held=false)=>{
    const declared=declaredOs(copy),confirmed=confirmedWriteOs(validity,copy),counted=confirmed!==null&&confirmed>declared?confirmed:declared;
    const reason=confirmed===null?'confirmation-mismatch':counted>BigInt(maxTotalOs)?'operator-fee-budget':policyMode?await stillAuthorizedToSign(copy,checked,held):null;
    live();
    return{reason,declared,confirmed,counted};
  };
  // Appends the linked confirmation line. It keeps only the executed transaction confirmedWriteOs checked member by
  // member, not the rest of the node's answer. attempt: the held attempt whose id and hold reason the line carries.
  const executedTransaction=(validity)=>{
    const tx=validity.response.data.transaction;
    return{hash:typeof tx.hash==='string'&&HASH.test(tx.hash)?tx.hash:null,content:tx.content};
  };
  const appendConfirmation=(bytes,copy,ids,validity,{declared,confirmed,counted},attempt=null)=>{
    appendApprovalLedgerLine(evidencePath,{format:EVIDENCE_FORMAT,approvalHash:ids.approvalHash,requestBytes:bytes,method:copy.method,address:copy.address,totalOs:counted.toString(),decision:'approved',approvalMode:'policy',policyReason:null,
      reservationId:ids.reservationId,...(attempt?.attemptId?{attemptId:attempt.attemptId,policyHold:attempt.reason}:{}),confirmation:executedTransaction(validity),declaredTotalOs:declared.toString(),
      confirmedRemovalsOs:confirmed.toString(),countedTotalOs:counted.toString(),recordedAt:clock()});
  };
  // The record's sign line, still open, from a fresh ledger read (an unreadable ledger rejects). Not refused after
  // stop(): settle completes a line this process already opened; confirm checks live() before it writes.
  const openSignLine=async(record)=>{
    const row=(await readPolicyLedger(evidencePath)).rows.find(entry=>entry.signAuthorized&&entry.reservationId===record.reservation.reservationId);
    if(row?.outcome!==null)throw new Error('seller policy reservation is unavailable');
    return row;
  };
  // Never earlier than its sign line, which the parser refuses: with a wall clock that was set back it gets the sign line's time, so an
  // end its caller has proven is always recorded, and a spent write counts for at least an hour after its approval. Returns that time.
  const appendCompletion=(row,outcome,reason,ids)=>{
    const at=Math.max(clock(),row.recordedAt);
    appendAttempt({...ids,outcome,...(outcome==='released'?{reason:RELEASE_REASONS.has(reason)?reason:'wallet-released'}:{}),recordedAt:at});
    return at;
  };
  const completeReservation=(request,record,row,outcome,reason,ids=record.reservation)=>{
    appendCompletion(row,outcome,reason,ids);
    open.delete(ids.reservationId);open.delete(record.attemptId);records.delete(request);
    for(const[key,other] of records)if(other.reservation?.reservationId===ids.reservationId)records.delete(key);
  };
  // Exact manual approval of one request: the operator's answer, recorded with the exact bytes it approved.
  const decideManually=async(request,attemptId,waiverId=null)=>{
    live();
    const declared=declaredOs(request);
    if(request?.method!=='sendTransaction'||declared===null||declared>BigInt(maxTotalOs))return false;
    const requestBytes=JSON.stringify(request),copy=JSON.parse(requestBytes),approvalHash=sha(requestBytes),notice=sellerNotice(copy);
    const closeSignal=AbortSignal.any([askSignal()??halt.signal,halt.signal]);
    if(closeSignal.aborted)throw stoppedClosingError();
    let accepted,answerAge=0;
    if(authorize){
      // The operation this ask belongs to, by reference: the channel ends the ask once it closes.
      const operation=currentCreateOperation();
      const answer=await new Promise((done,fail)=>{
        const stop=()=>done(STOPPED);closeSignal.addEventListener('abort',stop,{once:true});
        Promise.resolve(authorize(Object.freeze({approvalHash,request:copy,...(notice?{notice}:{}),...(operation?{operation}:{}),...(attemptId?{attemptId}:{})}),age=>{answerAge=age;})).then(done,fail).finally(()=>closeSignal.removeEventListener('abort',stop));
      });
      if(answer===STOPPED||closeSignal.aborted)throw stoppedClosingError();
      accepted=answer===true;
    }else{
      const terminal={input:process.stdin,output:process.stderr};
      if(!terminalApprovalAvailable(terminal))throw new Error('exact seller approval requires an interactive TTY');
      const listing=copy.content?.artifactKind==='Listing';
      if(listing&&stopRequested())return false;
      try{accepted=await askTerminalApproval({approvalHash,request:copy,notice,signal:listing?AbortSignal.any([stopSignal,closeSignal]):closeSignal,...terminal});}
      catch(error){if(listing&&stopRequested())return false;if(!closeSignal.aborted)throw error;throw stoppedClosingError();}
    }
    live();
    if(closeSignal.aborted)throw stoppedClosingError();
    accepted&&=JSON.stringify(request)===requestBytes;
    // The operator's answer precedes both the ledger lock and any policy recheck.
    if(accepted)decisions.set(request,decisionWindow(clock,clock()-answerAge,()=>serializedPolicy(evidencePath,async()=>{
      appendApprovalLedgerLine(evidencePath,{format:EVIDENCE_FORMAT,approvalHash,requestBytes,method:copy.method,address:copy.address??null,
        totalOs:declared.toString(),decision:'rejected',reason:'approval-expired',recordedAt:clock()});
    })));
    const record=()=>{
      const recordedAt=clock();
      if(closeSignal.aborted)throw stoppedClosingError();
      if(accepted)freezeRequest(request);
      appendApprovalLedgerLine(evidencePath,{format:EVIDENCE_FORMAT,approvalHash,requestBytes,method:copy.method,address:copy.address??null,totalOs:declared.toString(),decision:accepted?'approved':'rejected',...(attemptId?{attemptId}:{}),...(waiverId?{waiverId}:{}),recordedAt});
      return accepted;
    };
    // A held attempt's answer is recorded only while this ledger still has that attempt open, unsigned and
    // not yet answered for these bytes; an attempt that has ended (or another ledger's) gets no line and no approval. An
    // answer that names a waiverId likewise needs that refusal still unanswered for these bytes. Every answer,
    // including one with no attempt or waiver, is appended under the ledger's writer lock.
    // In every branch an answer is recorded and frozen only for the bytes the operator approved: a request changed
    // while this waited for the lock is refused, with no line and no freeze.
    const unchanged=()=>!accepted||JSON.stringify(request)===requestBytes;
    if(waiverId)return serializedPolicy(evidencePath,async()=>waiverOpen(await readPolicyLedger(evidencePath),waiverId,approvalHash)&&unchanged()&&record());
    if(!attemptId)return serializedPolicy(evidencePath,async()=>unchanged()&&record());
    return serializedPolicy(evidencePath,async()=>awaitingAnswer(await readPolicyLedger(evidencePath),attemptId,approvalHash)&&unchanged()&&record());
  };
  const approve=(request,validity,options={})=>{
    if(!policyMode){
      // A waiverId names one refusal; it never comes with an attemptId, and one that cannot name a refusal asks nothing.
      const waiverId=options?.waiverId;
      if(waiverId!==undefined&&(options.attemptId!==undefined||typeof waiverId!=='string'||!ATTEMPT_ID.test(waiverId)))return track(async()=>false);
      return track(()=>decideManually(request,typeof options?.attemptId==='string'&&ATTEMPT_ID.test(options.attemptId)?options.attemptId:null,waiverId??null));
    }
    return validity===undefined?approve.prepare(request):confirm(request,validity);
  };
  approve.decide=decide;
  approve.prepare=async(request)=>(await decide(request,{attempt:false})).outcome==='approved';
  approve.authorizeHeld=authorizeHeld;
  // Not refused after stop(): a shutdown that ends a manual answer still releases its attempt.
  approve.releaseHeld=(request,reason)=>fly(serializedPolicy(evidencePath,async()=>{const record=records.get(request);if(record&&!record.reservation)await endRecord(request,record,reason);}));
  approve.pause=pause;
  // stop() resolves once every operation in flight has ended and what the shutdown left unsigned (a held attempt
  // still waiting for its manual answer, a sign line that could not be retained) is released (rvd D-3). Every
  // release is tried; when any failed it rejects with the first failure, and what failed stays held, so a later
  // stop() (or releaseHeld, settle) ends it.
  const releaseUnsigned=async()=>{
    while(flights.size)await Promise.allSettled([...flights]);
    const unsigned=[...records].filter(([,record])=>!record.reservation),failures=[];
    if(unsigned.length)await serializedPolicy(evidencePath,async()=>{
      for(const[request,record]of unsigned)await endRecord(request,record,'operator-released').catch(error=>{failures.push(error);});
    }).catch(error=>{failures.push(error);});
    if(failures.length)throw failures[0];
  };
  approve.stop=()=>{
    stopped=true;halt.abort();for(const entry of pauses){clearTimeout(entry.timer);entry.fail(stoppedError(LEDGER_STOPPED));}pauses.clear();
    return idle??=releaseUnsigned().finally(()=>{idle=null;});
  };
  // Not refused after stop(), as releaseHeld: the wallet's outcome for a sign line it was already given is recorded.
  approve.settle=async(request,outcome,reason='wallet-released')=>{
    assertSettlementOutcome(outcome);
    if(outcome==='unknown')return;
    return fly(serializedPolicy(evidencePath,async()=>{
      const record=records.get(request),row=record?.reservation?await openSignLine(record):null;
      // The next write's approval proves nothing about an earlier one whose key was asked, also when that was saved while the ledger was read.
      if(record?.reopening&&outcome==='released'){records.delete(request);return;}
      if((row?.walletAsked||record?.walletAsked)&&reason==='replaced')return;
      if(row)completeReservation(request,record,row,outcome,reason);
      else if(record&&outcome==='released')await endRecord(request,record,reason);
    }));
  };
  // The caller proves that this exact write was withheld or that its closed commitment can never execute.
  // A withheld write releases only an unused line. A line on which the wallet was asked still owns the signer number.
  approve.releaseUnsent=(request,reason='unsent-at-restart')=>fly(serializedPolicy(evidencePath,async()=>{
    if(reason!=='never-executed'&&reason!=='unsent-at-restart')throw new TypeError('a known release reason is required');
    for(const row of(await readPolicyLedger(evidencePath)).rows.filter(entry=>entry.signAuthorized&&entry.outcome===null&&entry.retained!==true&&JSON.stringify(entry.request)===JSON.stringify(request))){
      if(reason==='unsent-at-restart'&&row.walletAsked)continue;
      appendCompletion(row,'released',reason,lineIds(row));
      open.delete(row.reservationId);
      for(const[held,record]of records)if(record.reservation?.reservationId===row.reservationId)records.delete(held);
    }
  }));
  // Retained authorizations are the ledger's own: sign lines marked retained:true, addressed by ledger id or found by
  // their exact bytes, never put in records or the shared slot. Nothing but settleById ends one. Whether a row is
  // retained is read from the ledger, never from this process's memory, so another approval object or a restart sees
  // the same thing.
  // The ledger as a retained operation reads it, with the policy lock held: a context line a crash tore is cut first,
  // as readableLedger does, and an unreadable ledger rejects with its own error rather than being waited for.
  const retainedLedger=async()=>{await cutTornContextLine(evidencePath);return readPolicyLedger(evidencePath);};
  // The open retained row with this id, for exactly requestText when a binding gives it.
  const openRetainedRow=(rows,ledgerId,requestText=null)=>{
    const row=rows.find(entry=>entry.retained===true&&entry.reservationId===ledgerId&&entry.outcome===null);
    if(!row||(requestText!==null&&retainedBytes(row)!==requestText))throw reservationUnavailable();
    return row;
  };
  // The exact bytes the row retains; a row whose parsed request no longer hashes to them is refused.
  const retainedBytes=(row)=>{
    const bytes=JSON.stringify(row.request);
    if(sha(bytes)!==row.approvalHash)throw approvalError('approval_ledger_mismatch','the retained request bytes do not match their recorded hash');
    return bytes;
  };
  const retainedHandle=(row)=>({ledgerId:row.reservationId,requestText:retainedBytes(row)});
  // The open retained row holding exactly these bytes (approvalHash is the hash of the bytes), or null. Two are
  // ambiguous and refused, never resolved by taking one.
  const exactRetained=(rows,requestText)=>{
    const approvalHash=sha(requestText),matches=rows.filter(row=>row.retained===true&&row.outcome===null&&row.approvalHash===approvalHash);
    if(matches.length>1)throw approvalError('approval_ambiguous','more than one open retained authorization holds these exact bytes');
    return matches[0]??null;
  };
  // Ends the sign line a failed append left open, under the same lock; the append's error is the caller's to keep.
  const releaseUnretained=async(ids)=>{
    const row=(await readPolicyLedger(evidencePath)).rows.find(entry=>entry.reservationId===ids.reservationId&&entry.outcome===null);
    if(row)appendCompletion(row,'released','sign-authorization-failed',ids);
  };
  // The one marked sign line of a retained authorization, synced. A line whose append throws is ended and its error
  // rethrown, so no handle is returned for it and a retry opens one fresh authorization.
  const appendRetainedSign=async(request,bytes,copy)=>{
    freezeRequest(request);
    const ids={reservationId:randomUUID(),approvalHash:sha(bytes)};
    try{appendApprovalLedgerLine(evidencePath,{format:SIGN_FORMAT,...ids,requestBytes:bytes,totalOs:copy.content.debit.totalOs,retained:true,recordedAt:clock()});}
    catch(error){await releaseUnretained(ids).catch(()=>{});throw error;}
    return{ledgerId:ids.reservationId,requestText:bytes};
  };
  // The refusals the operator waived, by the opaque waiver authorizeRetained handed out: only this process's own
  // waivers exist, so no caller can name a refusal it was not given.
  const waivers=new WeakMap();
  // The refusal of a paid write. The operator is told of one that holds only for now; a final one is the caller's to report.
  const retainedRefusal=(c,reason)=>{if(notNow(c.artifactKind,reason))tellNotNow(c,reason);return approvalRefusal(reason);};
  // Resolves the open retained authorization for exactly these bytes, else one new marked sign line once every check a
  // policy write passes allows it, or {waiver} for a definite refusal the operator may waive (one refusal line with
  // a waiverId is appended, and the waiver goes to authorizeRetainedWaived once the operator says yes). Any other
  // open sign line of this wallet nonce, marked or not, refuses sign-authorization-open, and a refusal that cannot be
  // waived rejects approval_refused; neither appends anything.
  const authorizeRetained=(request)=>locked(async()=>{
    if(!isPaymentEvidence(request))throw approvalError('invalid_params','retained approval is for payment-evidence SettlementEvidence writes only');
    const bytes=JSON.stringify(request),copy=JSON.parse(bytes),snapshot=await retainedLedger();
    const existing=exactRetained(snapshot.rows,bytes);
    if(existing)return retainedHandle(existing);
    if(await numberTaken(snapshot,copy.content))throw retainedRefusal(copy.content,'sign-authorization-open');
    const reason=await signRefusal(copy,snapshot)??await reread(request,{bytes});
    if(!reason){clearWaits(copy?.content);return appendRetainedSign(request,bytes,copy);}
    if(!manualReason(copy.content.artifactKind,reason))throw retainedRefusal(copy.content,reason);
    // A fee or job waiver needs room under both hourly limits, even when both caps apply.
    const wait=reason==='write-fee-cap'||reason==='job-write-limit'?budgetLimit(copy,snapshot,'job-write-limit'):null;
    if(wait)throw retainedRefusal(copy.content,wait);
    tellNotNow(copy.content,reason);
    // The refusal is logged before the operator is asked, as decide logs every refusal. Its waiverId is what the
    // operator's answer names, so only that answer counts no write however the write ends.
    const waiverId=randomUUID();
    appendRefusal(bytes,copy,reason,null,{waiverId});
    const waiver=Object.freeze({});waivers.set(waiver,{request,bytes,reason});
    return{waiver,waiverId};
  });
  // Reuse an open authorization for these bytes or check the current purchase and ledger, waiving just one reason.
  // The answer names the refusal by waiverId. Only the retained sign line counts as a write.
  const authorizeRetainedWaived=(waiver)=>locked(async()=>{
    const waived=waivers.get(waiver);
    if(!waived)throw approvalError('invalid_params','a retained waiver is one authorizeRetained returned');
    const{request,bytes,reason:waivedReason}=waived,copy=JSON.parse(bytes),snapshot=await retainedLedger();
    const existing=exactRetained(snapshot.rows,bytes);
    if(existing)return retainedHandle(existing);
    const reason=await signRefusal(copy,snapshot,waivedReason)??await reread(request,waived);
    if(reason)throw retainedRefusal(copy.content,reason);
    clearWaits(copy?.content);
    return appendRetainedSign(request,bytes,copy);
  });
  // The unambiguous open authorization for exactly these bytes, or null once a fresh read proves there is none.
  const openRetained=(requestText)=>locked(async()=>{
    if(typeof requestText!=='string')throw new TypeError('retained request text must be a string');
    const row=exactRetained((await retainedLedger()).rows,requestText);
    return row&&retainedHandle(row);
  });
  // The frozen request an open authorization retains, rebuilt from its bytes. It writes nothing and counts no write.
  const reopenRetained=(ledgerId)=>locked(async()=>{
    const requestText=retainedBytes(openRetainedRow((await retainedLedger()).rows,ledgerId)),request=JSON.parse(requestText);
    freezeRequest(request);
    return{ledgerId,requestText,request};
  });
  // The request names no block height, so the recorded confirmation says which transaction the authorization is for: a repeat
  // must have its hash (both without one are equal, a malformed one never is) and its signed height.
  const isRecordedTransaction=({confirmation},validity)=>{
    const executed=executedTransaction(validity),answered=validity.response.data.transaction.hash;
    return (executed.hash!==null||answered==null)&&executed.hash===confirmation?.hash&&executed.content.reference_block===confirmation.content?.reference_block;
  };
  // Resolves true when the node's executed CREATE of exactly this request passes the current checks, whatever an
  // earlier confirmation said; the linked confirmation line is appended once. A falsy or oversized confirmation, one
  // that is not this request's, or one of another transaction than the recorded one resolves false with nothing appended;
  // a refusal by current policy appends an unlinked decision line. A false answer leaves the authorization open.
  const confirmRetained=(ledgerId,validity,requestText=null)=>locked(async()=>{
    const row=openRetainedRow((await retainedLedger()).rows,ledgerId,requestText);
    if(!validity||!withinConfirmationBound(validity))return false;
    const bytes=retainedBytes(row),copy=JSON.parse(bytes),checks=await confirmationChecks(copy,validity);
    if(checks.confirmed===null||(row.confirmed!==null&&!isRecordedTransaction(row,validity)))return false;
    if(checks.reason){appendRefusal(bytes,copy,checks.reason);return false;}
    if(row.confirmed===null)appendConfirmation(bytes,copy,row,validity,checks);
    return true;
  });
  // The same checks for an authorization the operator gave alone (no ledger row): true only when all of them pass.
  const confirmManualRetained=(requestText,validity)=>track(async()=>{
    if(!validity||!withinConfirmationBound(validity))return false;
    return (await confirmationChecks(JSON.parse(requestText),validity)).reason===null;
  });
  // Ends an open authorization: a repeat of the same outcome changes nothing, a different one rejects
  // approval_settlement_conflict, and unknown ends nothing but still needs the authorization open. The ledger never
  // infers spent; only the caller's settlement writes it. Not refused after stop(), as settle: the wallet's outcome for
  // an authorization it was given is still recorded.
  const settleById=async(ledgerId,outcome,reason='wallet-released',requestText=null)=>{
    assertSettlementOutcome(outcome);
    return fly(serializedPolicy(evidencePath,async()=>{
      const row=(await retainedLedger()).rows.find(entry=>entry.retained===true&&entry.reservationId===ledgerId);
      if(!row||(requestText!==null&&retainedBytes(row)!==requestText)||(outcome==='unknown'&&row.outcome!==null))throw reservationUnavailable();
      if(outcome==='unknown'||row.outcome===outcome)return;
      if(row.outcome!==null)throw settlementConflict(row.outcome);
      appendCompletion(row,outcome,reason,{reservationId:row.reservationId,approvalHash:row.approvalHash});
    }));
  };
  // Include expired decisions in address history to account for possible signatures.
  const approvedCreateRequests=async({seller,address,sourceBinding,writesTo,asked=false},saved)=>{
    const ledger=await readPolicyLedger(evidencePath,saved);
    if(writesTo!==undefined){
      const valid=request=>requestShapeValid(request,{seller,address,sourceBinding});
      const written=addressHistory(ledger,writesTo,asked,id=>{
        try{return !open.has(id)&&sellerLock?.held()===true;}catch{return false;}
      },valid);
      if(written===null)return null;
      return vetDecisionHistory({...ledger,written},writesTo,asked,valid,()=>syncContextLedger(evidencePath),id=>open.has(id));
    }
    const confirmed=new Set(ledger.written.filter(line=>line.confirmed).map(line=>line.approvalHash));
    return ledger.rows.filter(row=>row.decision==='approved'&&(row.signAuthorized===true||(!row.policy&&!row.retainedAnswer&&!expiredManual.has(row)))&&[{},{listing:true}].some(shape=>requestShapeValid(row.request,{seller,address,sourceBinding},shape)))
      .map(row=>({request:row.request,approvalHash:row.approvalHash,...(confirmed.has(row.approvalHash)||row.outcome==='spent'?{confirmed:true}:{}),
        ...(row.neverRuns?{neverRuns:true,...(Number.isSafeInteger(row.referenceBlock)?{referenceBlock:row.referenceBlock}:{})}:row.closingBlock?{closing:true}:{})}));
  };
  approve.filingApprovals=()=>parsePolicyLedger(readFileSync(evidencePath,'utf8')).rows;
  Object.assign(approve,{authorizeRetained,authorizeRetainedWaived,openRetained,reopenRetained,confirmRetained,confirmManualRetained,settleById,approvedCreateRequests});
  // The anchor's reader proves inclusion of this request's retained CREATE. Uncertain reads keep its approval held.
  // A fresh ledger read and completion under one lock make repeated recovery idempotent; it never resends. It releases
  // only an open session line that `proof` shows was never signed or can never run, and keeps `proof` for the later sign gates.
  approve.reconcile=(included,proof=null,operationId)=>locked(async()=>{
    if(!policyMode)return{released:[],held:[]};
    neverSigned=proof??neverSigned;
    const{rows,attempts}=await readPolicyLedger(evidencePath),released=[],held=[];
    const describe=(row,extra)=>({jobId:row?.jobId??null,artifactKind:row?.request?.content?.artifactKind??null,...extra});
    for(const[attemptId,attempt]of attempts){
      if(operationId!==undefined||attempt.outcome!==null||attempt.reservation||open.has(attemptId))continue;
      held.push(describe(rows.find(row=>row.attemptId===attemptId),{attemptId,reservationId:null,approvalHash:attempt.approvalHash,state:attempt.manual?'approved-sign-unknown':'approval-unknown'}));
    }
    for(const row of rows){
      if(operationId!==undefined&&row.operationId!==operationId)continue;
      if(row.openAttempt||!row.policy||row.decision!=='approved'||row.outcome!==null||(!included&&open.has(row.reservationId)))continue;
      const ids={attemptId:row.attemptId,reservationId:row.reservationId??null,approvalHash:row.approvalHash};
      if(!decidedFromJournals(row)){held.push(describe(row,{...ids,state:'no-completion-record'}));continue;}
      let spent=false;
      try{if(included)spent=await untilStopped(()=>included(structuredClone(row.request)))===true;}catch{ /* unreadable inclusion stays held */ }
      if(spent){
        const openBecause=saveProven(row,()=>appendCompletion(row,'spent',undefined,lineIds(row)));
        if(openBecause!==null){held.push(describe(row,{...ids,state:'included-not-saved',openBecause}));continue;}
        open.delete(row.reservationId);open.delete(row.attemptId);
        for(const[request,record]of records)if(record.reservation?.reservationId===row.reservationId)records.delete(request);
        continue;
      }
      if(open.has(row.reservationId)&&(!row.walletAsked||signLineOfThisProcess(row.reservationId)))continue;
      const openBecause=await endNeverSigned({rows,attempts},row);
      if(openBecause===null){if(row.outcome==='released')released.push(describe(row,ids));continue;}
      let issuance='unknown';
      try{if(typeof policy.issuance==='function')issuance=await untilStopped(()=>policy.issuance(structuredClone(row.request),Object.freeze({reservationId:row.reservationId,approvalHash:row.approvalHash})));}catch{issuance='unknown';}
      held.push(describe(row,{...ids,state:issuance==='issued'?'issued-outcome-unknown':'issuance-unknown',...(openBecause===undefined?{}:{openBecause})}));
    }
    return{released,held};
  });
  return approve;
}

// Freeze the wallet-facing request so its retained bytes survive later asynchronous work.
function freezeRequest(value){
  if(value&&typeof value==='object'){
    for(const child of Object.values(value))freezeRequest(child);
    Object.freeze(value);
  }
}

// Optional context holds. The shipped seller uses NO_HOLD_POLICY.
// Under the policy lock, reserve all Vet writes at the fee cap against the
// job and before-payment limits in one synced line. Only later Vet writes
// convert slots (contextHoldRows), one per write. Manual mode reserves
// nothing and requires approval per write. Resolves null once reserved, or
// the refusal: 'request-shape', 'hold-conflict' (the holdId is bound to
// another job, effect, write count or fee cap), 'hold-released', or a limit
// (budgetRefusal). Refusals append nothing; an exact retry syncs the retained
// line and resolves null. Reserve and release first cut a context line a crash
// tore (cutTornContextLine). Both, and ready, reject with seller_context_ledger_unreadable,
// with its cause, for a ledger that cannot be read or its torn line cut, and a RangeError for an invalid clock.
// release: ends what is unused of the step's hold (all of the job's open holds
// when hold is absent) once the step has ended, definite or uncertain
// (releaseSellerContextHolds). A step a shutdown cut runs again only under a
// new hold for the writes still to make. Both reject with seller_state_locked
// while another process holds the ledger.
// A context host supplies its transportStore under its lifetime state lock and
// awaits ready before serving. Startup closes orphan/completed holds; reserve
// and release also await it and propagate its failure. Without a store this is
// only the low-level ledger primitive, with no cross-ledger startup recovery.
// ready resolves the released hold ids; it rejects on ledger, journal or sync
// errors, inconsistent bindings or an invalid release clock.
export function createSellerContextAdmission({evidencePath,sellerApproval,transportStore=null,now=()=>Date.now()}){
  const settings=sellerApprovalSettings(sellerApproval),policyMode=settings.mode==='policy';
  if(transportStore!==null&&typeof transportStore?.contextHoldState!=='function')throw new TypeError('context startup needs the transport store');
  const ready=transportStore===null?Promise.resolve([]):reconcileContextHolds({evidencePath,store:transportStore,now});
  let startupComplete=transportStore===null;
  ready.then(()=>{startupComplete=true;},()=>{});
  // Once ready, retain immediate queue ordering with the low-level ledger API.
  const afterStartup=work=>startupComplete?work():ready.then(work);
  const append=(line)=>appendContextLine(evidencePath,line);
  return Object.freeze({
    ready,
    reserve:({jobId,effect,writes,hold})=>afterStartup(()=>!policyMode?Promise.resolve(null):serializedPolicy(evidencePath,async()=>{
      if(!isCanonicalJobId(jobId)||typeof effect!=='string'||!HASH.test(effect)||!Number.isSafeInteger(writes)||writes<1||writes>SELLER_POLICY_MAX_WRITES||typeof hold!=='string'||!hold)return 'request-shape';
      const snapshot=await readContextLedger(evidencePath);
      const retained=snapshot.rows.find(row=>row.contextHold===hold);
      if(retained){
        if(retained.jobId!==jobId||retained.effect!==effect||retained.writes!==writes||retained.totalOs!==settings.maxWriteTotalOs)return 'hold-conflict';
        if(retained.released)return 'hold-released';
        syncContextLedger(evidencePath);return null;
      }
      const at=now();
      if(!Number.isSafeInteger(at)||at<0)throw new RangeError('context hold time must be a nonnegative safe integer');
      const refusal=budgetRefusal({jobId,totalOs:BigInt(settings.maxWriteTotalOs)*BigInt(writes),at,limits:settings,writes,snapshot});
      if(refusal)return refusal;
      await append({event:'hold',holdId:hold,jobId,effect,writes,totalOs:settings.maxWriteTotalOs,recordedAt:at});
      return null;
    })),
    release:({jobId,hold})=>afterStartup(()=>releaseSellerContextHolds({evidencePath,sellerApproval:settings,jobId,holdId:hold,now}).then(()=>{})),
  });
}

const appendContextLine=(evidencePath,line)=>appendApprovalLedgerLine(evidencePath,{format:CONTEXT_FORMAT,...line});
// A failed write undoes itself (appendApprovalLedgerLine), but a crash or a
// failed undo can still leave its line torn: the ledger's last line,
// unterminated, not complete JSON, and as far as it goes the start of a context
// line. That append never returned, so it reserved or released nothing; under
// the policy lock it is cut (by bytes) and synced, and the retry appends it
// whole. Any other unterminated or malformed line is left for the parser to
// refuse. A tail short enough to start an attempt, sign, evidence or header line
// as well is not known to be a context line: only the context transactions, which
// write nothing but context lines, cut it (atAnyLength); the approval decision
// leaves it, unread, until the ledger is repaired.
const lineStart=(format)=>Buffer.from(`{"format":${JSON.stringify(format)},`);
const TORN_CONTEXT_PREFIX=lineStart(CONTEXT_FORMAT);
const commonBytes=(a,b)=>{let count=0;while(count<a.length&&count<b.length&&a[count]===b[count])count++;return count;};
const AMBIGUOUS_TAIL_BYTES=Math.max(...[EVIDENCE_FORMAT,ATTEMPT_FORMAT,SIGN_FORMAT,ASKED_FORMAT,CLOSED_FORMAT,SELLER_LEDGER_HEADER_FORMAT].map(format=>commonBytes(TORN_CONTEXT_PREFIX,lineStart(format))));
// Called under the ledger's policy lock. Resolves once the ledger has no
// recognizable torn context line (a missing ledger has none); an ambiguous short
// tail stays and needs operator repair. Rejects on a read, truncate or sync error.
// Only a file that still has the size that was read is cut, in one synchronous run: a wallet-asked line, which its
// wallet appends outside the lock, is never cut with it.
export async function cutTornContextLine(evidencePath,{atAnyLength=false}={}){
  let bytes;
  try{bytes=await readFile(evidencePath);}catch(error){if(error.code==='ENOENT')return;throw error;}
  const start=bytes.lastIndexOf(0x0a)+1,tail=bytes.subarray(start);
  const shared=Math.min(tail.length,TORN_CONTEXT_PREFIX.length);
  if(!shared||!tail.subarray(0,shared).equals(TORN_CONTEXT_PREFIX.subarray(0,shared)))return;
  if(!atAnyLength&&tail.length<=AMBIGUOUS_TAIL_BYTES)return;
  try{JSON.parse(tail.toString('utf8'));return;}catch{/* torn: cut below */}
  if(statSync(evidencePath).size!==bytes.length)return;
  truncateSync(evidencePath,start);
  syncContextLedger(evidencePath);
}

// The ledger as a context transaction reads it, under its policy lock: the torn context line is cut first.
async function readContextLedger(evidencePath){
  try{await cutTornContextLine(evidencePath,{atAnyLength:true});return await readPolicyLedger(evidencePath);}
  catch(cause){throw Object.assign(new Error('seller context approval ledger cannot be read',{cause}),{code:'seller_context_ledger_unreadable'});}
}

// Ends a job's open context holds (only holdId, or the holds of the effect holdId names, when given) with one synced
// release line each, under the policy lock, and resolves the released hold
// ids. A ledger it cannot read, or a clock before a hold it would end, is
// refused before anything is written. With nothing open it syncs the job's
// retained lines and resolves []. Manual mode holds nothing: it resolves [] without
// touching the ledger. sellerApproval must be named; without it, throws a TypeError.
export function releaseSellerContextHolds({evidencePath,sellerApproval,jobId,holdId,now=()=>Date.now()}){
  if(sellerApproval===undefined)throw new TypeError('sellerApproval is required');
  if(sellerApprovalSettings(sellerApproval).mode!=='policy')return Promise.resolve([]);
  return serializedPolicy(evidencePath,async()=>{
    const {rows}=await readContextLedger(evidencePath);
    const openHolds=rows.filter(row=>row.contextHold&&!row.released&&row.jobId===jobId&&(holdId===undefined||row.contextHold===holdId||row.effect===holdId));
    return releaseContextRows({evidencePath,rows:rows.filter(row=>row.jobId===jobId),openHolds,now});
  });
}

function reconcileContextHolds({evidencePath,store,now}){
  return serializedPolicy(evidencePath,async()=>{
    const {rows}=await readContextLedger(evidencePath),openHolds=[];
    for(const row of rows.filter(row=>row.contextHold&&!row.released)){
      const state=store.contextHoldState({jobId:row.jobId,effect:row.effect});
      if(!['absent','complete','pending','uncertain','retry'].includes(state))throw new Error('unknown context hold state');
      if(state==='absent'||state==='complete')openHolds.push(row);
    }
    return releaseContextRows({evidencePath,rows,openHolds,now});
  });
}

async function releaseContextRows({evidencePath,rows,openHolds,now}){
  const at=now(),released=[];
  if(!Number.isSafeInteger(at)||at<0||openHolds.some(row=>at<row.recordedAt))throw new RangeError('context release cannot predate its hold');
  if(!openHolds.length&&rows.some(row=>row.contextHold))syncContextLedger(evidencePath);
  for(const open of openHolds){
    await appendContextLine(evidencePath,{event:'release',holdId:open.contextHold,jobId:open.jobId,recordedAt:at});
    released.push(open.contextHold);
  }
  return released;
}

// The closed table of seller writes, keyed by artifact kind (SettlementEvidence
// also by phase). Each row names the request kind; the artifact's exact
// members and their authorities without a purchase (artifact: the seller signs
// or produces it) and against the purchase (bound: null or a refusal reason);
// and its logical address. BEFORE_PAYMENT and AFTER_PAYMENT say when the write
// may happen. CREATE metadata adds artifactBinding for the demo request kind
// and deliveryBinding for a Deliverable (expectedCreate). Party members carry
// the Agreement's own claim spellings (p.buyer, p.seller), as the addresses
// and records derived from them do; the seller signs with policy.seller.
const SETTLEMENT_EVIDENCE_KIND='devnet-settlement-evidence-storage-create';
/** The request kind the client's payment-evidence adapter sends for the same write. It names the CREATE and a debit in OS, no block
 * height, and carries none of the display members or the stored text the other kinds add. */
export const PAYMENT_EVIDENCE_CREATE_KIND='payment-evidence-storage-create';
// The only request a retained authorization may hold: payment-phase SettlementEvidence in one of the two payment-evidence
// shapes, with exactly that shape's members (a delivery-phase one is the artifact-create kind). Values are checked by
// requestShapeValid.
const isPaymentEvidence=(request)=>{
  const c=request?.content,adapter=c?.kind===PAYMENT_EVIDENCE_CREATE_KIND;
  return (adapter||c?.kind===SETTLEMENT_EVIDENCE_KIND)&&c.artifactKind==='SettlementEvidence'&&exact(request,REQUEST_KEYS)
    &&exact(c,[...(adapter?PAYMENT_EVIDENCE_CONTENT_KEYS:REQUEST_CONTENT_KEYS),...(hasRigReference(c)?['referenceBlock']:[])])&&(!adapter||exact(c.debit,PAYMENT_EVIDENCE_DEBIT_KEYS));
};
const WRITE_KINDS=new Map([
  ['CompositeVerificationRecord',{kind:DEVNET_DEMO_ARTIFACT_KIND,
    artifact:(a,c,policy)=>isCompositeVerificationRecord(a)&&a.signature.signer===policy.seller,
    bound:(a,p)=>[p.buyer,p.seller].includes(a.evaluatedParty)?null:'evaluated-party',
    address:(c,a)=>compositeVerificationAddress(c.jobId,a.evaluatedParty)}],
  ['FinalityCommitmentRecord',{kind:DEVNET_DEMO_ARTIFACT_KIND,
    artifact:(a,c,policy)=>isFinalityCommitmentRecord(a)&&a.pattern==='fixed-price'&&a.signature.signer===policy.seller,
    bound:(a,p)=>!same(a.listingRef,p.listingPin)?'listing':a.agreementHash!==p.agreementHash?'agreement':same([...a.parties].sort(),[p.buyer,p.seller].sort())?null:'parties',
    address:c=>finalityCommitmentAddress(c.jobId)}],
  ['Deliverable',{kind:DEVNET_DEMO_ARTIFACT_KIND,
    artifact:(a,c,policy)=>isDevnetPurchasedReport(a,{producer:policy.seller}),
    bound:(a,p,c,policy)=>!same(a.listing,p.listingPin)?'listing':a.agreementHash!==p.agreementHash?'agreement':deliveryBindingRefusal(c,p,policy),
    address:c=>`dacs4:deliverable:${c.jobId}`}],
  ['SettlementEvidence:pay-dem',{kind:SETTLEMENT_EVIDENCE_KIND,
    artifact:(a,c,policy)=>exact(a,PAYMENT_EVIDENCE_KEYS)&&isSettlementEvidence(a)&&a.outcome==='success'&&a.paymentTxRefs.length===1&&exact(a.paymentTxRefs[0],['kind','txHash','blockNumber'])&&a.paymentTxRefs[0].kind==='demos'
      &&a.settlementFinality.model==='bft-final'&&a.settlementFinality.finalityObservedAt===a.observedAt&&a.signature.signer===policy.seller,
    bound:(a,p)=>!same(a.paymentAmount,{amount:demString(BigInt(p.amountOs)),currency:'DEM'})?'payment-amount':same(a.paymentTxRefs[0],p.paymentTxRef)?null:'payment-tx',
    address:(c,a,policy)=>{const index=listingPhaseIndex(policy.paymentPhaseIndex);return index===null?null:paymentEvidenceAddress(c.jobId,'demos-native:DEM',index);}}],
  ['SettlementEvidence:deliver-storage-program',{kind:DEVNET_DEMO_ARTIFACT_KIND,
    artifact:(a,c,policy)=>exact(a,DELIVERY_EVIDENCE_KEYS)&&isSettlementEvidence(a)&&a.outcome==='success'&&HASH.test(a.dacsSdkAuditSourceHash)&&HASH.test(a.deliverableContentHash)
      &&same(a.deliverableAnchor,{kind:'storage-program',locator:`dacs4:deliverable:${c.jobId}`})&&a.signature.signer===policy.seller,
    bound:(a,p,c,policy)=>deliveredHash(policy,c.jobId)===a.deliverableContentHash?null:'deliverable',
    address:c=>`dacs4:evidence:${c.jobId}`}],
]);

// The payload hash of the seller's verified, retained Deliverable for the job
// (the hash delivery evidence commits to), read like listingPin; null when the
// host supplies none, so no delivery evidence is approved without it.
function deliveredHash(policy,jobId){
  const hash=typeof policy.deliveredPayloadHash==='function'?policy.deliveredPayloadHash(jobId):null;
  return typeof hash==='string'&&HASH.test(hash)?hash:null;
}
const writeKind=(c,artifact)=>WRITE_KINDS.get(c.artifactKind==='SettlementEvidence'?`SettlementEvidence:${artifact.phase}`:c.artifactKind)??null;

// A Deliverable's delivery binding: its purchase, the verified Listing's
// delivery phase and its payload. Only fulfilmentId is the seller's own.
function deliveryBindingRefusal(c,p,policy){
  const binding=c.deliveryBinding,phaseIndex=listingPhaseIndex(policy.deliveryPhaseIndex);
  return phaseIndex!==null&&typeof binding?.fulfilmentId==='string'&&binding.fulfilmentId.length>0&&binding.fulfilmentId.length<=128
    &&same(binding,{version:'1',profile:DELIVERY_PROFILE,jobId:c.jobId,phase:'deliver-storage-program',phaseIndex,listing:p.listingPin,agreementHash:p.agreementHash,
      fulfilmentId:binding.fulfilmentId,purchaseAmount:{amount:demString(BigInt(p.amountOs)),currency:'DEM'},payloadHash:c.contentHash})?null:'delivery-binding';
}

// The host reads phase indexes from protocolSupport(its verified Listing).
// Missing phase context (null) cannot authorize an automatic phase write.
function listingPhaseIndex(read){
  const index=typeof read==='function'?read():null;
  return Number.isSafeInteger(index)&&!Object.is(index,-0)&&index>=0?index:null;
}

// CORE CF-5: a request's exact JSON (its CREATE and stored artifact) admitted
// as raw UTF-8: no duplicate member, unsafe number, lone surrogate or nesting
// over 128, as the SDK admits received bytes. Throws for anything else.
function admittedJson(text){
  if(typeof text!=='string'||!text.isWellFormed())throw new TypeError('exact request JSON is not well-formed text');
  return admitRawJson(Buffer.from(text,'utf8'));
}

// The request as the packaged wallet shows it, before any member is used:
// exact members, this seller's wallet and network, and well-typed coordinates.
// purpose, evidence, sending and debit.note are display text.
// No request names a referenceBlock any more. A saved approval of an older rig seller can, pinned to that rig's genesis; it stays readable.
function hasRigReference(c){
  return c?.kind!==PAYMENT_EVIDENCE_CREATE_KIND && Number.isSafeInteger(c?.referenceBlock) && c.referenceBlock>=0
    && typeof c.chainIdentity==='string' && activeRig()?.chain.genesisHash===c.chainIdentity;
}
// With {listing:true} the request is a Listing's, which belongs to no job and names `listing:<listingId>` instead.
function requestShapeValid(request,policy,{listing=false}={}){
  const c=request?.content,adapter=c?.kind===PAYMENT_EVIDENCE_CREATE_KIND;
  const extra=[...(hasRigReference(c)?['referenceBlock']:[]),
    ...(c?.artifactKind==='Deliverable'?['deliveryBinding']:[])];
  return exact(request,REQUEST_KEYS)&&request.method==='sendTransaction'&&request.address===policy.address&&typeof request.purpose==='string'
    &&exact(c,[...(adapter?PAYMENT_EVIDENCE_CONTENT_KEYS:REQUEST_CONTENT_KEYS),...extra])&&c.action===CREATE_ACTION
    &&(listing?c.artifactKind==='Listing'&&typeof c.jobId==='string'&&c.jobId.startsWith('listing:'):KINDS.has(c.artifactKind)&&isCanonicalJobId(c.jobId))&&c.owner===policy.seller&&c.wallet===policy.address
    &&typeof c.logicalAddress==='string'&&c.logicalAddress.length>0&&c.logicalAddress.length<=256&&c.programName===c.logicalAddress.replace(/:/g,'%3A')
    &&Number.isSafeInteger(c.nonce)&&c.nonce>=1&&Number.isSafeInteger(c.timestamp)&&c.timestamp>=0
    &&c.network===policy.sourceBinding.network&&c.chainIdentity===policy.sourceBinding.chainIdentity
    &&(adapter?c.artifactKind==='SettlementEvidence'
      :c.contentHashProfile===CONTENT_HASH_PROFILE&&typeof c.evidence==='string'&&typeof c.sending==='string'&&same(c.networkBinding,policy.sourceBinding));
}

// The SDK (or, for the Deliverable, seller) structure validator of each kind the
// policy writes. Structure only: no signature, anchor or purchase context is
// verified here; the producers verify what they sign.
const ARTIFACT_STRUCTURE_VALIDATORS={
  CompositeVerificationRecord:isCompositeVerificationRecord,
  FinalityCommitmentRecord:isFinalityCommitmentRecord,
  SettlementEvidence:async(artifact)=>(await validateSettlementEvidenceStructure(artifact)).decision==='valid',
  Deliverable:isDevnetPurchasedReport,
};

// True when the artifact is valid for its (policy-written) kind.
async function artifactStructureValid(artifactKind,artifact){
  return (await ARTIFACT_STRUCTURE_VALIDATORS[artifactKind](artifact))===true;
}

// The declared debit in OS, [storage fee, SDK gas, network fee, RPC fee], or
// null unless exact: canonical DEM strings, no seller amount or additional fee,
// the SDK's fixed gas, and both totals the sum of the parts.
function debitOs(d){
  if(!exact(d,['storageFeeDem','sellerAmountDem','sdkGasDem','networkFeeDem','rpcFeeDem','additionalFeeDem','totalDem','totalOs','note'])
    ||d.sellerAmountDem!=='0'||d.additionalFeeDem!=='0'||typeof d.note!=='string'||typeof d.totalOs!=='string'||!OS.test(d.totalOs))return null;
  const fees=exactFees(['storageFeeDem','sdkGasDem','networkFeeDem','rpcFeeDem'].map(key=>demOs(d[key])),d.totalOs);
  return fees!==null&&demOs(d.totalDem)===BigInt(d.totalOs)?fees:null;
}

// The four fees (null for one that is not an amount) when the storage fee is positive, the gas is the SDK's fixed 1 DEM
// and the total is their sum; otherwise null.
const exactFees=(fees,totalOs)=>fees.includes(null)||fees[0]<=0n||fees[1]!==OS_PER_DEM||fees.reduce((a,b)=>a+b,0n)!==BigInt(totalOs)?null:fees;

// The payment-evidence adapter's debit in OS, in debitOs's order, or null unless exact: canonical OS strings, no additional fee.
function paymentEvidenceDebitOs(d){
  if(!exact(d,PAYMENT_EVIDENCE_DEBIT_KEYS)||d.additionalFeeOs!=='0'||typeof d.totalOs!=='string'||!OS.test(d.totalOs))return null;
  return exactFees([d.storageFeeOs,d.gasOs,d.networkFeeOs,d.rpcFeeOs].map(value=>typeof value==='string'&&OS.test(value)?BigInt(value):null),d.totalOs);
}

// The declared debit of a request's content in OS, whichever debit shape its kind carries, or null.
const declaredFees=(c)=>c?.kind===PAYMENT_EVIDENCE_CREATE_KIND?paymentEvidenceDebitOs(c.debit):debitOs(c?.debit);

// The one CREATE this seller should sign for the request's coordinates and
// artifact: the seller CREATE builder's operation with the row's exact
// metadata, or null when the builder refuses them.
function expectedCreate(row,c,artifact,policy){
  let op;
  try{op=buildStorageProgramCreatePayload({from:c.wallet,storageAddress:c.storageAddress,programName:c.programName,logicalAddress:c.logicalAddress,signedListing:artifact,nonce:c.nonce,timestamp:c.timestamp}).content.data[1];}catch{return null;}
  // Every CREATE carries the seller's source binding. Beside it, the adapter's carries only the logical address, the artifact kind and two hashes.
  const bindings={networkBinding:policy.sourceBinding,...(c.kind===PAYMENT_EVIDENCE_CREATE_KIND?{}:{
    ...(row.kind===DEVNET_DEMO_ARTIFACT_KIND?{artifactBinding:{version:'1',policy:DEVNET_DEMO_ARTIFACT_POLICY,authority:policy.artifactAuthority,artifactKind:c.artifactKind,jobId:c.jobId,logicalAddress:c.logicalAddress,writer:policy.seller}}:{}),
    ...(c.artifactKind==='Deliverable'?{deliveryBinding:c.deliveryBinding}:{})})};
  Object.assign(op.metadata,{contentHash:c.contentHash,envelopeHash:c.envelopeHash,artifactKind:c.artifactKind,...bindings});
  return op;
}

// Whether the request carries exactly the expected CREATE and its artifact's hashes. The wallet's other requests carry
// the CREATE in canonical bytes with the artifact's stored bytes and byte count. The adapter's carries the CREATE as
// JSON in its own key order (equal by value) and hashes the canonical artifact.
function createMatches(row,c,{artifact},policy){
  if(row.kind===DEVNET_DEMO_ARTIFACT_KIND&&typeof policy.artifactAuthority!=='string')return false;
  const op=expectedCreate(row,c,artifact,policy);
  try{
    if(op===null||c.contentHash!==contentHash(artifact))return false;
    if(c.kind===PAYMENT_EVIDENCE_CREATE_KIND)return same(JSON.parse(c.exactCreate),op)&&c.envelopeHash===sha(canonicalize(artifact));
    return c.exactCreate===canonicalize(op)&&c.exactStorageBytes===JSON.stringify(op.data)&&c.envelopeHash===sha(c.exactStorageBytes)&&c.storageBytes===Buffer.byteLength(c.exactStorageBytes);
  }catch{return false;}
}

// The artifact a request stores and the byte count the node charges the storage fee for: the request's exactStorageBytes,
// or the data member of the adapter's CREATE. Throws for CREATE or stored text that is not admitted JSON, and for an
// artifact that is not an object.
function storedArtifact(c){
  const create=admittedJson(c.exactCreate),adapter=c.kind===PAYMENT_EVIDENCE_CREATE_KIND,artifact=adapter?create.data:admittedJson(c.exactStorageBytes);
  if(!artifact||typeof artifact!=='object'||Array.isArray(artifact))throw new TypeError('the stored artifact is not an object');
  return{artifact,storageBytes:adapter?Buffer.byteLength(JSON.stringify(artifact)):c.storageBytes};
}

// Whether a write row admits a request kind: its own, and for payment-phase SettlementEvidence the adapter's too.
const rowAdmits=(row,kind)=>row?.kind===kind||(row?.kind===SETTLEMENT_EVIDENCE_KIND&&kind===PAYMENT_EVIDENCE_CREATE_KIND);

// The resolver's projection as one closed state: none (no seller record of
// the job), closed (a buyer outside closed access, or an ended purchase),
// draft (a proposal with no signed Agreement), agreed-unpaid, paid, or
// indeterminate (any other projection, or unknown payment authority). The
// parties are the Agreement's primary claims, checked as the SDK compares
// them: a canonical Demos agent buyer, this seller by CF-3 identity, and two
// distinct identities. The Agreement's transport binding is the buyer's own and shares only the policy's network, chain
// identity, pin version and binding version (sharesBindingTuple); as a whole, with its endpoint, transport authority and
// publication declarations, it is exactly the binding the buyer's verified Agreement CREATE signed. The admitted write `c` shares the same tuple: its own
// networkBinding, or for the payment-evidence adapter (which carries none) the policy's binding its request was checked
// against. Payment names the transaction the observer verified, and only then.
function purchaseState(p,policy,jobId,c){
  if(!sharesBindingTuple(c.kind===PAYMENT_EVIDENCE_CREATE_KIND?policy.sourceBinding:c.networkBinding,policy.sourceBinding))return 'indeterminate';
  if(p===null)return 'none';
  if(p===false)return 'closed';
  if(!exact(p,PURCHASE_KEYS)||p.jobId!==jobId||canonicalDemosAgentPublicKey(p.buyer)===null||!sameCanonicalClaimIdentity(p.seller,policy.seller)||sameCanonicalClaimIdentity(p.buyer,p.seller)
    ||!same(p.listingPin,policy.listingPin())||typeof p.amountOs!=='string'||!POSITIVE_OS.test(p.amountOs)||![true,false,null].includes(p.prePaymentOpen))return 'indeterminate';
  if(p.agreementHash===null)return p.sourceBinding===null&&p.verifiedAgreementBinding===null&&p.paymentObserved===null&&p.paymentTxRef===null?'draft':'indeterminate';
  if(typeof p.agreementHash!=='string'||!HASH.test(p.agreementHash)||!sharesBindingTuple(p.sourceBinding,policy.sourceBinding)
    ||!same(p.sourceBinding,p.verifiedAgreementBinding)||typeof p.paymentObserved!=='boolean'
    ||(p.paymentObserved?!isPaymentTxRef(p.paymentTxRef):p.paymentTxRef!==null))return 'indeterminate';
  return p.paymentObserved?'paid':p.prePaymentOpen===false?'closed':'agreed-unpaid';
}

// What a purchase state allows this write: null, a refusal, or a hold for
// exact manual approval (HOLD_REASONS): a Vet record before the seller holds
// an Agreement, or a write before payment while buyer cancellation is
// unknown. A held write (its exact bytes manually approved) is not held again.
function stateRefusal(state,p,c,held){
  if(state==='indeterminate')return 'purchase';
  if(state==='closed')return 'purchase-closed';
  if(AFTER_PAYMENT.has(c.artifactKind))return state==='paid'?null:state==='agreed-unpaid'?'payment-not-observed':'purchase';
  if(state==='paid')return 'payment-already-observed';
  if(state!=='agreed-unpaid')return c.artifactKind!=='CompositeVerificationRecord'?'purchase':held?null:'seller-record-missing';
  return p.prePaymentOpen===true||held?null:'cancellation-unknown';
}

// Fresh purchase authority for an admitted write: its state and, with a seller
// record, the bindings its artifact names (row.bound). A hold is returned only
// when every other check passes.
async function purchaseRefusal(row,c,artifact,policy,held){
  const p=await policy.resolvePurchase(c.jobId),state=purchaseState(p,policy,c.jobId,c),reason=stateRefusal(state,p,c,held);
  if((state==='none'||state==='closed')&&c.artifactKind==='CompositeVerificationRecord'
    &&artifact.signature?.signer===policy.seller&&endedVetWrite(artifact)){
    return BigInt(c.debit.totalOs)<=50n*OS_PER_DEM?null:'write-fee-cap';
  }
  if(reason&&!HOLD_REASONS.has(reason))return reason;
  return (state==='none'?null:row.bound(artifact,p,c,policy))??reason;
}

/** Validate one exact seller write request; return null when policy may approve it, else a reason.
 * Checks, in order: the request's shape ('request-shape'), its exact debit ('debit') under limits.maxWriteTotalOs
 * ('write-fee-cap'), that its CREATE and stored text can be read (storedArtifact, 'create-bytes'; a
 * payment-evidence-storage-create request has no stored text, so its artifact is its CREATE's data and its debit is
 * in OS), its write kind (WRITE_KINDS, 'request-shape'), its exact CREATE and stored bytes against the one expected
 * CREATE and its storage fee against the stored byte count ('create-bytes'), the artifact's job id ('artifact'),
 * structure ('artifact-structure'), members ('artifact') and logical address ('logical-address'),
 * then fresh purchase authority (purchaseRefusal). 'seller-record-missing' and 'cancellation-unknown' are holds for
 * exact manual approval, returned only once everything else passes; held (these exact bytes were manually approved)
 * waives them and nothing else. Payment evidence must name the purchase's verified paymentTxRef ('payment-tx');
 * delivery evidence the hash policy.deliveredPayloadHash(jobId) returns ('deliverable'). Never throws for a
 * malformed request; purchase resolver and policy input errors propagate. */
export async function policyRefusal(request,policy,limits,{held=false}={}){
  if(!requestShapeValid(request,policy))return 'request-shape';
  const c=request.content,fees=declaredFees(c);
  if(fees===null)return 'debit';
  if(BigInt(c.debit.totalOs)>BigInt(limits.maxWriteTotalOs))return 'write-fee-cap';
  let stored;
  try{stored=storedArtifact(c);}catch{return 'create-bytes';}
  const{artifact}=stored,row=writeKind(c,artifact);
  if(!rowAdmits(row,c.kind))return 'request-shape';
  if(!createMatches(row,c,stored,policy)||fees[0]!==BigInt(Math.max(1,Math.ceil(stored.storageBytes/STORAGE_CHUNK_BYTES)))*OS_PER_DEM)return 'create-bytes';
  if(artifact.jobId!==c.jobId)return 'artifact';
  if(!await artifactStructureValid(c.artifactKind,artifact))return 'artifact-structure';
  if(!row.artifact(artifact,c,policy))return 'artifact';
  if(c.logicalAddress!==row.address(c,artifact,policy))return 'logical-address';
  return purchaseRefusal(row,c,artifact,policy,held===true);
}

/** Return the sender removals in OS (storage fee plus SDK gas) a node confirmed for exactly this policy-checked
 * request, or null. Node 61b8e75 executes the request's CREATE: its exact content keys, destination, network and
 * chain identity, data ['storageProgram', exactCreate], the declared fees, and exactly its four sender edits in
 * order (confirmedEditsMatch). Wire amounts are whole-DEM numbers before the denomination fork, OS strings after
 * it (amount '0'). Bound to its transaction hash, the executed answer may also carry the nonce, timestamp and
 * nonce step as decimal strings, and a gas_operation with exactly the declared fees, as the client reader accepts
 * (sdk-provider.mjs anchorContentMatches). Never rounds or coerces a fee. */
export function confirmedWriteOs(validity,request){
  const data=validity?.response?.data,tx=data?.transaction,c=tx?.content,r=request?.content,fees=declaredFees(r);
  const hashBound=typeof tx?.hash==='string'&&HASH.test(tx.hash),{wireOs,integer,feesMatch}=feeReaders(c,fees,hashBound);
  if(fees===null||validity?.result!==200||data?.valid!==true||data.custom_charges!=null
    ||!(data.gas_operation==null||(exact(data.gas_operation,['fees'])&&feesMatch(data.gas_operation.fees,['network_fee','rpc_fee','additional_fee'])))
    ||signedContentDebitOs(c,request,{hashBound})===null)return null;
  return confirmedEditsMatch(c.gcr_edits,r,c.data[1].metadata,fees,wireOs,integer,hashBound?tx.hash:null)?fees[0]+fees[1]:null;
}

// A CREATE content's wire amounts (whole DEM before the denomination fork, OS strings after it), integers and fees.
function feeReaders(c,fees,hashBound){
  const postFork=c?.amount==='0';
  const wireOs=(value)=>postFork?(typeof value==='string'&&OS.test(value)?BigInt(value):null)
    :Number.isSafeInteger(value)&&value>=0&&!Object.is(value,-0)?BigInt(value)*OS_PER_DEM:null;
  const integer=(value,expected)=>value===expected||(hashBound&&value===String(expected));
  const feesMatch=(value,keys)=>exact(value,keys)&&['network_fee','rpc_fee','additional_fee'].every((key,i)=>wireOs(value[key])===[fees[2],fees[3],0n][i]);
  return{postFork,wireOs,integer,feesMatch};
}

/** The sender debit in OS (declared storage fee plus SDK gas) of a CREATE transaction `content` that is exactly the one the
 * wallet-displayed `request` declares (members, sender, storage address, nonce and timestamp, or with `hashBound` their decimal
 * strings, network, chain, exactCreate data and fees), else null. A payment evidence's content must name a block height, which its
 * request does not; a request that names one under a selected rig is matched by exactly that height. Never throws. */
export function signedContentDebitOs(c,request,{hashBound=false}={}){
  const r=request?.content,fees=declaredFees(r);
  if(fees===null)return null;
  const{postFork,integer,feesMatch}=feeReaders(c,fees,hashBound);
  const reference=hasRigReference(r);
  const hasHeight=c!=null&&Object.hasOwn(c,'reference_block');
  if(r.kind===PAYMENT_EVIDENCE_CREATE_KIND&&!hasHeight)return null;
  if(reference&&(!hasHeight||c.reference_block!==r.referenceBlock))return null;
  if(Object.hasOwn(r,'referenceBlock')&&!reference)return null;
  if(hasHeight&&(!Number.isSafeInteger(c.reference_block)||c.reference_block<0))return null;
  if(!exact(c,hasHeight?[...CONFIRMED_CONTENT_KEYS,'reference_block']:CONFIRMED_CONTENT_KEYS)||c.type!=='storageProgram'||!(postFork||c.amount===0)||c.from!==r.wallet||c.from_ed25519_address!==r.wallet
    ||c.to!==r.storageAddress||!integer(c.nonce,r.nonce)||!integer(c.timestamp,r.timestamp)||c.network!==r.network||c.chainIdentity!==r.chainIdentity
    ||!Array.isArray(c.data)||c.data.length!==2||c.data[0]!=='storageProgram'||JSON.stringify(c.data[1])!==r.exactCreate
    ||!feesMatch(c.transaction_fee,['network_fee','rpc_fee','additional_fee','rpc_address'])||c.transaction_fee.rpc_address!==null)return null;
  return fees[0]+fees[1];
}

// The executed edits of one storage CREATE, in order: the storage fee removal,
// this exact CREATE at its address, the SDK gas removal and a one-step nonce
// increment, each the wallet's and none rolled back (as sdk-provider.mjs
// anchorEditsMatch checks them in the client).
function confirmedEditsMatch(edits,r,metadata,[storageFee,gas],wireOs,integer,txHash){
  if(!Array.isArray(edits)||edits.length!==4)return false;
  const expected=[['balance','remove',storageFee],['storageProgram'],['balance','remove',gas],['nonce','add']];
  return edits.every((e,i)=>{
    if(e?.type!==expected[i][0]||e.isRollback!==false||!(e.txhash===''||(txHash!==null&&e.txhash===txHash)))return false;
    if(i===1)return exact(e,['type','target','isRollback','txhash','context'])&&e.target===r.storageAddress
      &&exact(e.context,['operation','sender','data'])&&e.context.operation==='CREATE_STORAGE_PROGRAM'&&e.context.sender===r.wallet
      &&exact(e.context.data,['variables','metadata'])&&JSON.stringify(e.context.data.variables)===r.exactCreate&&JSON.stringify(e.context.data.metadata)===JSON.stringify(metadata);
    return exact(e,['type','operation','isRollback','account','txhash','amount'])&&e.operation===expected[i][1]&&e.account===r.wallet
      &&(i===3?integer(e.amount,1):wireOs(e.amount)===expected[i][2]);
  });
}


// The ledger, parsed. This process's wallet appends its wallet-asked line outside the lock, so a read may end inside that line;
// a text without its last newline is read again in one synchronous run, which no append of this process can meet.
async function readPolicyLedger(evidencePath,saved){
  let text='';
  try{text=await readFile(evidencePath,'utf8');if(text&&!text.endsWith('\n'))text=readFileSync(evidencePath,'utf8');}catch(error){if(error.code!=='ENOENT')throw error;}
  return parsePolicyLedger(text,saved);
}

/** Run work() holding the approval ledger's writer lock: after this process's earlier ledger writers, then under the
 * cross-process lock in `<ledger>.policy-lock`. Resolves or rejects as work does; rejects with code
 * seller_state_locked, before work runs, while another live process holds that lock. */
export function serializedPolicy(evidencePath,work){
  const key=resolve(evidencePath),result=(policyTails.get(key)??Promise.resolve()).then(async()=>{
    // Reuse the process lock separately from the operator's lifetime lock.
    // Every ledger writer shares it, including releases and exact retries.
    await mkdir(dirname(key),{mode:0o700}).catch(error=>{if(error.code!=='EEXIST')throw error;});
    const directory=`${key}.policy-lock`;
    await mkdir(directory,{mode:0o700}).catch(error=>{if(error.code!=='EEXIST')throw error;});
    const lock=await acquireSellerStateLock(directory);
    try{return await work();}finally{lock.release();}
  }),tail=result.catch(()=>{});
  policyTails.set(key,tail);
  void tail.then(()=>{if(policyTails.get(key)===tail)policyTails.delete(key);});
  return result;
}

const policyTails=new Map();

const KINDS=new Set(['CompositeVerificationRecord','FinalityCommitmentRecord','SettlementEvidence','Deliverable']);

const BEFORE_PAYMENT=new Set(['CompositeVerificationRecord','FinalityCommitmentRecord']);

const AFTER_PAYMENT=new Set(['SettlementEvidence','Deliverable']);

const CREATE_ACTION='immutable DACS storage anchor CREATE';
const CONTENT_HASH_PROFILE='SDK CF-1 signed scope (top-level signature/signatures omitted)';
const DELIVERY_PROFILE='dacs-native-delivery-publication/v1';
const OS_PER_DEM=1_000_000_000n;
// The node charges 1 DEM of storage fee per started 10 KiB of stored bytes.
const STORAGE_CHUNK_BYTES=10_240;

const REQUEST_KEYS=['method','address','purpose','content'];

// The request content members besides a Deliverable's deliveryBinding.
const REQUEST_CONTENT_KEYS=['kind','action','artifactKind','jobId','owner','wallet','logicalAddress','storageAddress','programName','contentHash','contentHashProfile','envelopeHash',
  'storageBytes','exactStorageBytes','exactCreate','nonce','timestamp','debit','network','chainIdentity','networkBinding','evidence','sending'];

// The members of the payment-evidence adapter's request content and of its debit (OS strings).
const PAYMENT_EVIDENCE_CONTENT_KEYS=['kind','action','artifactKind','jobId','owner','wallet','logicalAddress','storageAddress','programName','contentHash','envelopeHash',
  'exactCreate','nonce','timestamp','network','chainIdentity','debit'];
const PAYMENT_EVIDENCE_DEBIT_KEYS=['storageFeeOs','gasOs','networkFeeOs','rpcFeeOs','additionalFeeOs','totalOs'];

// Exact pay-dem and delivery SettlementEvidence members, as the packaged wallet admits them.
const PAYMENT_EVIDENCE_KEYS=['evidenceVersion','jobId','phase','outcome','paymentTxRefs','paymentAmount','settlementFinality','observedAt','signature'];
const DELIVERY_EVIDENCE_KEYS=['evidenceVersion','jobId','phase','outcome','dacsSdkAuditSourceHash','deliverableContentHash','deliverableAnchor','observedAt','signature'];

// The purchase resolver's projection members (seller-purchase-source.mjs).
const PURCHASE_KEYS=['jobId','seller','buyer','listingPin','sourceBinding','verifiedAgreementBinding','agreementHash','amountOs','paymentObserved','paymentTxRef','prePaymentOpen'];

// The executed CREATE content keys (Node 61b8e75, as the client checks them), the payment-evidence adapter's included.
const CONFIRMED_CONTENT_KEYS=['type','from','from_ed25519_address','to','amount','data','nonce','timestamp','transaction_fee','network','chainIdentity','gcr_edits'];

// The members a buyer's Agreement binding shares with the seller's source binding: the SR-2 readback's tuple for another writer's
// binding and the binding version. Each must be a non-empty string equal to the seller's; the buyer's endpoint, authority and
// publications are its own.
const SHARED_BINDING_MEMBERS=['network','chainIdentity','pinVersion','bindingVersion'];
const sharesBindingTuple=(buyer,seller)=>SHARED_BINDING_MEMBERS.every(key=>typeof buyer?.[key]==='string'&&buyer[key].length>0&&buyer[key]===seller?.[key]);
// Canonical equality; anything that is not JSON is unequal.
const same=(a,b)=>{try{return canonicalize(a)===canonicalize(b);}catch{return false;}};

// A canonical DEM decimal string in OS, or null; demString is its inverse.
const demOs=(value)=>typeof value==='string'&&/^(0|[1-9][0-9]*)(\.[0-9]{0,8}[1-9])?$/.test(value)?BigInt(value.split('.')[0])*OS_PER_DEM+BigInt((value.split('.')[1]??'').padEnd(9,'0')):null;
const demString=(os)=>{const fraction=(os%OS_PER_DEM).toString().padStart(9,'0').replace(/0+$/,'');return fraction?`${os/OS_PER_DEM}.${fraction}`:`${os/OS_PER_DEM}`;};

// The write kind and artifact of a request policyRefusal admitted; throws for one it refuses as malformed.
function admittedWrite(request){
  const c=request.content,{artifact}=storedArtifact(c),row=writeKind(c,artifact);
  if(!row)throw new TypeError('the request names no seller write kind');
  return{c,artifact,row};
}

/** Await fresh purchase authority for a write before payment (null for any other write): null while its purchase
 * is still open and still the one its exact artifact names, else a refusal or hold reason (as policyRefusal; held:
 * true when these exact bytes were manually approved). Throws for a request policyRefusal refuses as malformed;
 * resolver errors propagate; callers must append synchronously after this resolves. */
export async function stillOpenBeforePayment(request,policy,held=false){
  const{c,artifact,row}=admittedWrite(request);
  return BEFORE_PAYMENT.has(c.artifactKind)?purchaseRefusal(row,c,artifact,policy,held===true):null;
}

/** Await fresh purchase authority immediately before sign authority, for any write: as stillOpenBeforePayment
 * before payment; after payment, null while the purchase is still paid and still the one its exact artifact
 * names (listing, Agreement, amount, payment transaction, delivered payload and delivery binding), else a refusal reason. Throws as stillOpenBeforePayment. */
export async function stillAuthorizedToSign(request,policy,held=false){
  const{c,artifact,row}=admittedWrite(request);
  return purchaseRefusal(row,c,artifact,policy,held===true);
}
