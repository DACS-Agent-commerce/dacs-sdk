import { canContinueCreate } from './job-create-continuation.mjs';
import { isDeadRefusedCreate, isProvenUnsignedAbsence, PASSIVE_RETAINED_READ } from '../dacs/native-dem-delivery-consumer.mjs';
import { withNativeObservationEvidence } from '../dacs/native-observation-evidence.mjs';
import { listingPin, protocolSupport } from '../dacs/purchase-protocol.mjs';
import { attachIdentityPresentation, identityPresentationInput, DEM_RAIL, purchaseSupport, verifyComponent } from '../dacs/listing.mjs';
import { CONTROL_PROVED, checkPresentation, compositeVerificationAddress, contentHash, createInMemoryFencedSessionStore, identityBundleHash, partyVetCore, verifyCompositeVerificationRecord, vetPhaseFailureClass, sellerFulfilmentVetModeOf, SELLER_FULFILMENT_VET_MODES } from '@kynesyslabs/dacs';
import { addressForClaim } from '../dacs/demos-claims.mjs';
import { assertKitOperationAdmitted } from '../kit-operation-guard.mjs';
import { runExplicitResume } from '../dacs/explicit-resume.mjs';
import { sellerContextScopeHash } from '../dacs/seller-transport-auth.mjs';
import { operatorBuyerAccessConfig } from './buyer-access.mjs';
import { currentAuthorizationFor, isSellerCreatePass } from './create-pass.mjs';
import { signInPass, signRetainedInPass } from './wallet-signature-pass.mjs';
import { OperationError } from '../operations.mjs';
import { sellerDiagnostic } from '../seller-diagnostics.mjs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { types as nodeTypes } from 'node:util';
import { admitRawJson, canonicalize, isCanonicalJobId, sameCanonicalClaimIdentity, sha256Hex } from '@kynesyslabs/dacs';

// Only a provider constructed here can supply fresh evidence to the seller.
// A context descriptor or a serialized reply cannot supply the reader.
const pairReaders = new WeakMap();
export const directedPairReader = provider => pairReaders.get(provider);

export const COUNTERPARTY_QUESTION_MS = 10_000;
export const COUNTERPARTY_WAIT_MS = 240_000;
const READ_AGAIN_MS = 1_000;
const without = (value, name) => { const rest = { ...value }; delete rest[name]; return rest; };
const closed = () => Object.assign(new Error('the purchase is no longer pending'), { code: 'not-pending' });
const unsettled = () => Object.assign(new Error('buyer evaluation has no authoritative outcome yet'), { code: 'seller_vet_reconciliation_required' });
const noChallenge = () => Object.assign(new Error('counterparty issueChallenge failed', { cause: new DOMException('counterparty deadline expired', 'TimeoutError') }), { code: 'counterparty_vet_unavailable' });

function sleepAbortable(ms, signal) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

export async function waitForCounterpartyRecord({
  job, request, readRecord, unattempted, allowUnattempted = false, signal, monotonicNow, deadlineMs,
  questionTimeoutMs = COUNTERPARTY_QUESTION_MS, pollMs = READ_AGAIN_MS, sleep = sleepAbortable, unanswered = unsettled, untilEnded = false,
}) {
  assertKitOperationAdmitted('agreementContextProvider.resolveBuyer');
  for (;;) {
    if (signal?.aborted || job.open() !== true) throw closed();
    const remaining = deadlineMs - monotonicNow();
    if (remaining <= 0) throw unanswered();
    const timeoutMs = Math.min(questionTimeoutMs, remaining);
    const controller = new AbortController();
    let timer, onAbort, read, asked;
    try {
      const stop = new Promise((_, reject) => {
        onAbort = () => { reject(closed()); controller.abort(signal.reason); };
        signal?.addEventListener('abort', onAbort, { once: true });
        timer = setTimeout(() => { reject(unsettled()); controller.abort(); }, timeoutMs);
      });
      asked = readRecord(request, { signal: controller.signal, timeoutMs });
      read = await Promise.race([stop, asked]);
    } catch (error) {
      if (signal?.aborted || job.open() !== true) throw closed();
      if (!controller.signal.aborted && error?.code !== 'counterparty_vet_unavailable') throw error;
      read = { status: 'indeterminate' };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      controller.abort();
      // The stopped try ends before the caller goes on. callCounterparty ends it at its own time limit at the latest.
      if (untilEnded) await Promise.allSettled([asked]);
    }
    if (signal?.aborted || job.open() !== true) throw closed();
    if (monotonicNow() >= deadlineMs) throw unanswered();
    if (read?.status === 'present') return read;
    if (allowUnattempted && unattempted(read, request)) return read;
    if (read?.status !== 'indeterminate') throw unsettled();
    const waitMs = Math.min(pollMs, deadlineMs - monotonicNow());
    if (waitMs <= 0) throw unanswered();
    await sleep(waitMs, signal);
  }
}

function buyerQuestion(record, evaluation, requirement, presented, possibleRequirements) {
  const hash = record?.requirementHash;
  const found = possibleRequirements(requirement).get(hash);
  if (!found || sha256Hex(canonicalize(found)) !== hash) fail('record-other-requirement', 'the record names an unknown requirement');
  return { evaluation: { ...evaluation, requirement: hash }, requirement: found, presented };
}

export async function runSellerCounterpartyFlow({
  job, evaluation, identity, counterparty, state, prepareSellerAnswer, checkAnswer, signPresentation,
  readRecord, evaluate, otherSide, vetRows, requirement, possibleRequirements, deps, receiptOf, now, pin = null,
  monotonicNow = now, signal, attemptDeadlineMs = monotonicNow() + COUNTERPARTY_WAIT_MS,
  questionTimeoutMs, pollMs, sleep, usableChallenge, authorizeEffect, guard, releaseIssuance, issuanceKey, unattempted,
}) {
  assertKitOperationAdmitted('agreementContextProvider.resolveBuyer');
  let kept = await state.readPresentation(job);
  if (kept === null) {
    await authorizeEffect(job);
    const idempotencyKey = await issuanceKey(job, null);
    if (signal?.aborted || job.open() !== true) throw closed();
    // Asked again like the record question: the buyer answers the same key with the same saved challenge.
    const { challenge } = await waitForCounterpartyRecord({
      job, request: { jobId: job.jobId, buyer: evaluation.evaluator, seller: evaluation.subject, idempotencyKey },
      readRecord: async (question, options) => ({ status: 'present', challenge: await counterparty.issueChallenge(question, options) }),
      signal, monotonicNow, deadlineMs: attemptDeadlineMs, questionTimeoutMs, pollMs, sleep, unanswered: noChallenge, untilEnded: true,
    });
    const prepared = prepareSellerAnswer(challenge, { evaluation, identity, now: now() });
    if (!usableChallenge(challenge)) {
      await releaseIssuance(job, idempotencyKey);
      fail('seller_challenge_invalid', 'buyer challenge expired before retention');
    }
    if (signal?.aborted || job.open() !== true) throw closed();
    kept = await state.savePreparedPresentation(job, prepared);
  }
  const signedBundle = await signPresentation(job, kept);
  const { presented, claims } = checkAnswer(signedBundle, kept.challenge);
  if (pin && !same(presented.for, evaluation)) throw unsettled();
  const request = { jobId: job.jobId, buyer: evaluation.evaluator, seller: evaluation.subject, identityBundle: signedBundle, requirement };
  const waitRecord = (allowUnattempted) => waitForCounterpartyRecord({
    job, request, readRecord, unattempted, allowUnattempted, signal, monotonicNow, deadlineMs: attemptDeadlineMs, questionTimeoutMs, pollMs, sleep,
  });
  const retained = await waitRecord(true);
  let record;
  if (retained?.status === 'present') record = retained.record;
  else if (unattempted(retained, request)) {
    await authorizeEffect(job);
    if (!usableChallenge(kept.challenge)) fail('seller_challenge_expired', 'buyer challenge expired before evaluation');
    guard(job, 'counterparty Vet');
    try { record = await evaluate(request); }
    catch (error) {
      if (signal?.aborted || job.open() !== true) throw error;
      record = (await waitRecord(false)).record;
    }
  } else throw unsettled();
  if (signal?.aborted || job.open() !== true) throw closed();
  const question = buyerQuestion(record, evaluation, requirement, presented, possibleRequirements);
  const side = await otherSide(vetRows, [record], question, deps, receiptOf, pin, claims);
  return Object.freeze({ signedBundle, side });
}

export async function resumableTwoSided({ directedVet, seller, jobId, open }) {
  const own = await directedVet.saved(seller, jobId);
  return own?.body?.overallDecision === 'pass' && open() === true ? Object.freeze({ again: true }) : null;
}

const operationQueues=new Map(),signingContext=new AsyncLocalStorage();
const clone=(value)=>JSON.parse(canonicalize(value));
const same=(a,b)=>canonicalize(a)===canonicalize(b);
const liveJob=(row,job)=>Boolean(row?.binding&&same(row.binding,job.binding)&&typeof job.incarnation==='string'&&row.lifecycle?.incarnation===job.incarnation&&['open','selected'].includes(row.lifecycle.state));
const fail=(code,message,cause)=>{throw Object.assign(new Error(message,{cause}),{code});};
// Pending receipts and native uncertainty keep anchor work retryable; signed bytes stay retained.
const PENDING_RECEIPT_STATES=new Set(['accepted','included']);
// A busy or full store changed nothing, so the write that met it may be repeated.
const RETRYABLE_STORE_CODES=new Set(['journal-busy','journal-capacity']);
const RETRYABLE_ANCHOR_CODES=new Set(['indeterminate','seller_wallet_journal_full',...RETRYABLE_STORE_CODES]);
// A wallet refuses with this code only before it produced any signature.
const DEFINITIVE_REFUSAL_CODES=new Set(['user_rejected']);
const STORE_WRITE_ATTEMPTS=3;
// Repeats a fenced, idempotent write that met a busy or full store. Used only
// after the signer answered, where giving up would hold the step for good.
async function retryStoreWrite(write) {
  for(let attempt=1;;attempt+=1){
    try{return await write();}
    catch(error){if(attempt>=STORE_WRITE_ATTEMPTS||!RETRYABLE_STORE_CODES.has(error?.code))throw error;}
  }
}
function requireJobId(jobId) {
  if (!isCanonicalJobId(jobId)) fail('job_invalid','jobId must be a canonical uppercase ULID');
}
const PARTY_VET_STATE='dacs-devnet-demo-party-vet-state/v2';
const freshOps=()=>({buyer:{checkpoints:{},steps:{},signing:{}},seller:{checkpoints:{},steps:{},signing:{}}});
// The demo requirement is empty, so a party Vet has no attempts and signs only
// its composite record, in this SDK step.
const SIGNING_STEP='composite';
// How often a takeover re-reads and re-classifies a step whose evidence moved while it awaited authorization.
const RECONCILE_ATTEMPTS=3;
const PRESENTATION_LOOKUP_MAX_BYTES=4096, PRESENTATION_LOOKUP_TIMEOUT_MS=10000;
const presentationBytes=bundle=>Buffer.from(identityPresentationInput(bundle).bytes).toString('hex');
const presentationUnknown=(message,cause)=>fail('seller_presentation_indeterminate',message,cause);
// A job with anchor intents but no party Vet state: its Vets were started by
// an earlier server version (or its state was deleted after its purchase
// ended). It is refused for good, before anything is read back, signed or sent.
export const LEGACY_PARTY_VET_STATE='legacy_party_vet_state_missing';
// This context profile supports an explicitly empty buyer requirement on
// sellers. It is independent of the Listing's requirements on buyers.
export const SELLER_REQUIREMENT=Object.freeze({requirementVersion:'1',required:Object.freeze([]),preferredPresentation:'any'});

// A job's Vet state, one row in the seller's party Vet store (its own file,
// next to the artifact journal that holds the anchor's CREATE intents): the
// binding, written before any Vet signature; whether a write was ever
// started; both Vets' SDK operation checkpoints and the write-ahead record of
// each signature; the context the seller's Agreement step reads; or a
// quarantine marker. Every change is one atomic read, compare and write that
// bumps the row's revision, the discipline of the protocol revision CAS (#26):
// a writer whose binding no longer holds writes nothing.
function partyVetState(store,writer) {
  const keyFor=(jobId)=>{requireJobId(jobId);return `party-vet/${sha256Hex(canonicalize([writer,jobId]))}`;};
  const mine=(row,jobId)=>{
    if(row.version!==PARTY_VET_STATE||row.writer!==writer||row.jobId!==jobId)fail('indeterminate','the retained party Vet state is not this job\'s');
    return row;
  };
  const read=async(jobId)=>{const row=await store.read(keyFor(jobId));return row?clone(mine(row,jobId)):null;};
  // change is synchronous: undefined keeps the row, null deletes it.
  const update=async(jobId,change)=>{
    const row=await store.update(keyFor(jobId),(stored,rows)=>{
      const current=stored?mine(stored,jobId):null,next=change(current&&clone(current),rows);
      return next===undefined||next===null?next:{...next,version:PARTY_VET_STATE,writer,jobId,revision:(current?.revision ?? 0)+1};
    });
    return row&&clone(row);
  };
  const jobs=async()=>(await store.entries()).map(([,row])=>row).filter((row)=>row?.version===PARTY_VET_STATE&&row.writer===writer&&typeof row.jobId==='string').map((row)=>row.jobId);
  const serializeStep=(jobId,role,key,work)=>{
    requireJobId(jobId);
    const storeKey=store.storeId??store,lane=canonicalize([writer,jobId,role,key]);
    const queues=operationQueues.get(storeKey)??new Map();operationQueues.set(storeKey,queues);
    const result=(queues.get(lane)??Promise.resolve()).then(work),tail=result.catch(()=>{});
    queues.set(lane,tail);
    void tail.then(()=>{if(queues.get(lane)===tail)queues.delete(lane);if(!queues.size&&operationQueues.get(storeKey)===queues)operationQueues.delete(storeKey);});
    return result;
  };
  return{read,update,jobs,serializeStep};
}

const rejectedAuthorization=verdict=>({status:'authorization-rejected',reason:['fenced','expired','indeterminate'].includes(verdict?.reason)?verdict.reason:'indeterminate'});
// One execution's observation log is bounded; past either bound its coverage is unknown and the step is held.
const PROVENANCE_MAX_ENTRIES=256,PROVENANCE_MAX_BYTES=1048576;
// A cause is kept only as its closed diagnostic code, never as error text or a raw code; no decision reads it.
const storedCause=error=>({code:sellerDiagnostic(error?.code).code});
const closureAt=(entries,stage)=>entries.some(entry=>entry.result.kind==='closure'&&(stage===undefined||entry.stage===stage));
// The log of a failed step, only when it is this exact step's and this execution's and covers the whole path; else null.
const failureLog=(old,role)=>{
  const {provenance}=old;
  return provenance?.operationHash===old.operationHash&&provenance.inputHash===old.inputHash&&provenance.role===role
    &&provenance.owner===old.owner&&provenance.coverage==='complete'&&Array.isArray(provenance.entries)?provenance.entries:null;
};
// What a retained failed signing step permits. Written-ahead bytes without a signature are held unless the log shows
// the final guard stopped the run before the signer; a kept signature or a closure lets the step be taken over.
const signingVerdict=(entry,log)=>{
  if(entry?.signedBytes&&!entry.signature&&!(log&&closureAt(log,'signing-after-write-ahead')))return'held';
  return entry&&(entry.signature||(log&&closureAt(log)))?'reconsider':'replay';
};
// What a retained failed anchor step permits. A refusal the provider proved, or a log that exists and holds no
// callback at all (the SDK refused before any source contact), replays; any other complete log is reconsidered
// from fresh evidence; no log is held. The SDK's error text, code and category decide nothing.
const anchorVerdict=log=>!log?'held':log.length===0||log.some(entry=>entry.result.kind==='refusal')?'replay':'reconsider';

// Reserve before execution. Completed results replay; an interrupted
// pending step holds for authoritative reconciliation and never executes again.
// With `reconcile` (the orchestrator Vet mode) a pending or failed step is taken over instead
// when its retained evidence proves where it stopped (see `reclaim`). A failed step keeps the
// log of its execution, and that log alone decides whether the failure replays, is reconsidered
// or is held (see `signingVerdict` and `anchorVerdict`); without `reconcile` every failure replays.
// Signing context belongs to this async invocation, including concurrent keys.
function durableOperationStore(state,job,role,{now,clock,wait={pending:false},reconcile}) {
  const own=(current)=>{if(!liveJob(current,job))fail('binding-changed','the job\'s party Vet binding changed; nothing was written');return current.ops[role];};
  Object.defineProperty(clock,'step',{configurable:true,get:()=>{const scope=signingContext.getStore();return scope?.clock===clock?scope.view:null;}});
  const terminalFailure=error=>{const entry=sellerDiagnostic(error?.code,error);return{name:'Error',message:entry.code,...entry};};
  const replayFailure=(retained,cause)=>{const failure=terminalFailure(retained);return Object.assign(new Error(failure.message,{cause:cause??failure}),failure);};
  const run=(input,authorized=false)=>{
    const {operationKey,operationHash,inputHash,step,execute,authorize}=input;
    const key=canonicalize({operationKey,step}),owner=randomUUID();
    const identity={operationHash,inputHash};
    // What a failed step permits: the orchestrator reads the provider's own provenance; the counterparty mode replays.
    const verdictOf=(old,entry)=>!reconcile?'replay':step===SIGNING_STEP?signingVerdict(entry,failureLog(old,role)):anchorVerdict(failureLog(old,role));
    const takeable=(old,entry)=>old.state==='pending'?step!==SIGNING_STEP||!entry?.signedBytes||Boolean(entry.signature):verdictOf(old,entry)==='reconsider';
    const kept=(old,entry)=>{
      if(old.operationHash!==operationHash||old.inputHash!==inputHash)fail('conflict','party Vet effect key conflict');
      if(old.state==='failed'){
        if(verdictOf(old,entry)!=='replay')fail('indeterminate','the retained party Vet step failed with a cause that is not proven final; authoritative reconciliation is required');
        throw replayFailure(old.error);
      }
      if(old.state==='complete'||(old.state===undefined&&Object.hasOwn(old,'value')))return clone(old.value);
      fail('indeterminate','the retained party Vet step has an unknown outcome; authoritative reconciliation is required');
    };
    const done=value=>authorized?{status:'complete',value}:value;
    // Orchestrator mode only. Takes over a pending or failed step whose retained evidence proves where it stopped:
    // a signing step with a kept signature (reused), with no bytes written ahead (the signer cannot have run) or
    // whose log shows a closed purchase check stopped it before the signer, an anchor step whose record reads back
    // finalized (completed from the readback) or is proven unsigned. A failed step is taken over only if its log allows it.
    // Authorization comes first and writes nothing if refused. One transaction then moves the step and its signing
    // entry to this owner, only while the whole row is still the revision that was classified; otherwise it reads again.
    // Answers null (reserve or replay as usual), {answer} (done: completed or authorization refused) or {owned} (run it).
    const reclaim=async()=>{
      for(let attempt=0;attempt<RECONCILE_ATTEMPTS;attempt++){
        const observed=await state.read(job.jobId),ops=own(observed),old=ops.steps[key],entry=ops.signing[key]??null;
        if(!old||!['pending','failed'].includes(old.state))return null;
        if(old.operationHash!==operationHash||old.inputHash!==inputHash||entry&&(entry.operationHash!==operationHash||entry.inputHash!==inputHash))fail('conflict','party Vet effect key conflict');
        const decision=!takeable(old,entry)?null:step===SIGNING_STEP?{}:await reconcile({step,inputHash,checkpoints:ops.checkpoints});
        if(decision?.refused){if(old.state==='failed')throw replayFailure(old.error);return null;}
        if(!decision)return null;
        if(authorized){const verdict=await authorize();if(verdict?.status!=='authorized')return{answer:rejectedAuthorization(verdict)};}
        let taken=false;
        await state.update(job.jobId,current=>{
          if(current.revision!==observed.revision)return undefined;
          const latest=own(current);
          latest.steps[key]=decision.value===undefined?{...identity,state:'pending',owner}:{...identity,state:'complete',value:clone(decision.value)};
          if(entry)latest.signing[key]={...entry,reservation:owner};
          taken=true;return current;
        });
        if(taken)return decision.value===undefined?{owned:true}:{answer:done(clone(decision.value))};
      }
      fail('indeterminate','the retained party Vet step kept changing; nothing was run again');
    };
    return state.serializeStep(job.jobId,role,key,()=>signingContext.run(null,async()=>{
      const taken=reconcile?await reclaim():null;
      if(taken?.answer!==undefined)return taken.answer;
      let replay=false,value;
      if(!taken)await state.update(job.jobId,current=>{
        const ops=own(current),old=ops.steps[key];
        if(old){value=kept(old,ops.signing[key]);replay=true;return undefined;}
        if(step===SIGNING_STEP&&ops.signing[key])fail('indeterminate','a legacy written-ahead signing step requires authoritative reconciliation');
        ops.steps[key]={...identity,state:'pending',owner};return current;
      });
      if(replay)return done(value);
      const fenced=ops=>{const pending=ops.steps[key];if(pending?.state!=='pending'||pending.owner!==owner)fail('binding-changed','the party Vet operation reservation changed');};
      // Never deletes a kept signature in orchestrator mode: the step stays pending with it. Bytes written ahead without a
      // signature are cleared too, since clear runs only where no signature was made (a refusal, or a fault before the signer).
      const clear=()=>state.update(job.jobId,current=>{const ops=own(current);fenced(ops);if(reconcile&&ops.signing[key]?.signature)return undefined;delete ops.steps[key];if(ops.signing[key]?.reservation===owner)delete ops.signing[key];return current;});
      if(authorized&&!taken){
        let verdict;
        try{verdict=await authorize();}catch(error){try{await clear();}catch(cause){throw new AggregateError([error,cause],'party Vet authorization cleanup failed',{cause});}throw error;}
        if(verdict?.status!=='authorized'){await clear();return rejectedAuthorization(verdict);}
      }
      let view=null;
      try{if(step===SIGNING_STEP){
        let at=now();if(!Number.isSafeInteger(at)||at<0)fail('indeterminate','party Vet signing time is unavailable');
        await state.update(job.jobId,current=>{
          const ops=own(current);fenced(ops);
          const existing=ops.signing[key];
          if(existing){if(!taken||existing.reservation!==owner)fail('conflict','party Vet signing identity already exists');at=existing.generatedAt;return undefined;}
          ops.signing[key]={...identity,generatedAt:at,reservation:owner};return current;
        });
        view=Object.freeze({key,generatedAt:at});
      }else await state.update(job.jobId,current=>{fenced(own(current));});}catch(error){try{await clear();}catch(cause){throw Object.assign(new AggregateError([error,cause],'party Vet preparation cleanup failed',{cause}),{code:'indeterminate'});}throw error;}
      const signer={called:false},log={entries:[],bytes:0,coverage:'complete'};
      const scope=Object.freeze({state,jobId:job.jobId,role,key,owner,clock,view,signer,log});
      const finish=outcome=>retryStoreWrite(()=>state.update(job.jobId,current=>{const ops=own(current);fenced(ops);ops.steps[key]={...identity,...outcome};return current;}));
      // Before the signer ran, only a busy or full store left the step open; after it,
      // only the wallet's own refusal proves nothing was signed. Both leave a way back.
      const hasWayBack=error=>signer.called?DEFINITIVE_REFUSAL_CODES.has(error?.code):RETRYABLE_STORE_CODES.has(error?.code);
      wait.pending=false;wait.terminal=false;
      try{value=clone(await signingContext.run(scope,execute));}
      catch(error){
        if(!wait.terminal&&((step==='composite-anchor'&&wait.pending)||hasWayBack(error))){
          try{await clear();}catch(cause){throw Object.assign(new AggregateError([error,cause],'party Vet pending cleanup failed',{cause}),{code:'indeterminate'});}
          throw error;
        }
        const failure=terminalFailure(error);
        // The failure and the execution's whole log are kept in one update, so neither survives without the other.
        try{await finish({state:'failed',error:failure,owner,provenance:{...identity,owner,role,coverage:log.coverage,entries:log.entries}});}
        catch(cause){throw Object.assign(new AggregateError([error,cause],'party Vet failure could not be durably retained',{cause}),{code:'indeterminate'});}
        throw replayFailure(failure,error);
      }
      // The step ran, so a result that cannot be kept is uncertain, whatever the store reports about its own write.
      try{await finish({state:'complete',value});}
      catch(cause){throw Object.assign(new Error('party Vet result could not be durably retained',{cause}),{code:'indeterminate'});}
      return done(clone(value));
    }));
  };
  const signingScope=()=>{
    const scope=signingContext.getStore();
    if(scope?.state!==state||scope.jobId!==job.jobId||scope.role!==role||!scope.view)fail('write-ahead-missing','a party Vet signature outside its active written-ahead step');
    return scope;
  };
  const signingFence=(ops,scope)=>{if(ops.steps[scope.key]?.state!=='pending'||ops.steps[scope.key]?.owner!==scope.owner)fail('binding-changed','the party Vet signing reservation changed');};
  // Stores the exact bytes the step asks to sign, before the signer; answers
  // the signature already stored for them, if any.
  const writeAhead=async(bytes)=>{
    const scope=signingScope(),step=scope.view,hex=Buffer.from(bytes).toString('hex');
    let entry;
    await state.update(job.jobId,(current)=>{
      const ops=own(current);signingFence(ops,scope);entry=ops.signing[step.key];
      if(entry?.generatedAt!==step.generatedAt)fail('binding-changed','the written-ahead party Vet record changed; nothing was signed');
      if(entry.signedBytes!==undefined){if(entry.signedBytes!==hex)fail('conflict','the record to sign differs from its written-ahead bytes; nothing was signed');return undefined;}
      entry.signedBytes=hex;
      return current;
    });
    return entry.signature ?? null;
  };
  const recordSignature=async(bytes,signature)=>{
    const scope=signingScope(),step=scope.view,hex=Buffer.from(bytes).toString('hex');
    await retryStoreWrite(()=>state.update(job.jobId,(current)=>{
      const ops=own(current);signingFence(ops,scope);const entry=ops.signing[step.key];
      if(entry?.generatedAt!==step?.generatedAt||entry.signedBytes!==hex)fail('binding-changed','the written-ahead party Vet record changed; the signature was not kept');
      if(entry.signature!==undefined){if(entry.signature!==signature)fail('conflict','the signer gave another signature for the same written-ahead bytes');return undefined;}
      entry.signature=signature;
      return current;
    }));
  };
  // Called right before the signer, so a failed step knows whether one may have signed.
  const markSignerCall=()=>{signingScope().signer.called=true;};
  // Appends one entry to the running step's log, when this call runs inside that step's execution; the step keeps the
  // log only if it fails. An entry that would pass a bound marks the log's coverage unknown instead.
  const record=(stage,phase,result)=>{
    const scope=signingContext.getStore();
    if(scope?.state!==state||scope.jobId!==job.jobId||scope.role!==role)return;
    const entry={stage,phase,result},size=JSON.stringify(entry).length,log=scope.log;
    if(log.entries.length>=PROVENANCE_MAX_ENTRIES||log.bytes+size>PROVENANCE_MAX_BYTES){log.coverage='unknown';return;}
    log.entries.push(entry);log.bytes+=size;
  };
  return{writeAhead,recordSignature,markSignerCall,record,operationStore:{
    load:async(key)=>{const value=own(await state.read(job.jobId)).checkpoints[key];return value===undefined?null:clone(value);},
    compareAndSet:async({operationKey,expected,next})=>{
      let changed=false;
      await state.update(job.jobId,(current)=>{
        const checkpoints=own(current).checkpoints;
        if(!same(checkpoints[operationKey] ?? null,expected))return undefined;
        checkpoints[operationKey]=clone(next);changed=true;
        return current;
      });
      return changed;
    },
    runOnce:run,
    runOnceAuthorized:input=>run(input,true),
  }};
}

// Produces both genuine partyVetCore composites and the exact derive input
// consumed by buyer and seller. Native receipts are verified again before the
// canonical logical refs enter the Agreement. store: the seller's party Vet
// store (party-vet-store.mjs), one per seller, shared by every route that
// writes this seller's Vets.
// retainedScope({jobId,buyer}) (seller context route, seller-context-route.mjs
// createSellerContextRecords): the scope of that buyer's completed route step
// from the seller's durable records, or null. Without a constructor reader, `bindRetainedScope(reader)` sets it once.
// vetMode: `counterparty` (absent) has the buyer verify and sign the seller's own
// Vet record; `tp1-g3-orchestrator` has this seller wallet sign both records, with
// the Listing's exact seller bundle, and never calls `counterparty`. It is fixed
// here and cannot be changed by a request, a bundle or the Listing. Any other
// value, or an anchor composed in another mode, throws a TypeError before the
// store is used. The returned capability exposes the mode.
// runCreate: the wallet-session port's `runCreate` (or another runCreate
// createSellerCreatePass issued); any other value throws a TypeError after the
// guard check. Each Vet component signature and the identity presentation is
// made in its pass, right after the effect boundary's final checks, and the
// presentation is retained in the job's effect history. resolveBuyer,
// recoverBuyer and resolveSeller check the kit operation guard at each call.
export function createDevnetDemoAgreementContextProvider({anchor,wallet,listing,store,runCreate,buyerAccess=null,retainedScope=null,counterparty=null,vetMode:vetModeOption,now=()=>Date.now(),monotonicNow=()=>performance.now(),sleep=(ms)=>new Promise((resolve)=>setTimeout(resolve,ms)),log=(line)=>process.stderr.write(line)}) {
  assertKitOperationAdmitted('createDevnetDemoAgreementContextProvider');
  if(!isSellerCreatePass(runCreate))throw new TypeError('runCreate must be a pass that createSellerCreatePass or the wallet-session port issued');
  const vetMode=sellerFulfilmentVetModeOf(vetModeOption);
  if(vetMode===null) throw new TypeError('unsupported Vet mode');
  if(sellerFulfilmentVetModeOf(anchor?.vetMode)!==vetMode) throw new TypeError('the native anchor and the Vet provider are composed in different Vet modes');
  const orchestrator=vetMode===SELLER_FULFILMENT_VET_MODES.tp1G3Orchestrator;
  if(anchor?.writer!==wallet?.claim || listing?.seller?.identity?.presentedBy!==wallet?.claim || typeof wallet?.signBytes!=='function') throw new TypeError('Vet producer and native anchor must belong to the seller');
  if(typeof anchor.hasIntent!=='function') throw new TypeError('the native anchor must answer whether a CREATE intent is retained');
  if(!store || !['read','update','entries'].every((key)=>typeof store[key]==='function')) throw new TypeError('party Vet state requires the seller\'s party Vet store');
  const access=operatorBuyerAccessConfig(buyerAccess);
  const assertAccess=(buyer)=>{
    if(!access&&anchor.source==='dacs-devnet-demo-native-artifacts/v1')throw new OperationError('buyer_access_closed','operator buyerAccess capability is missing');
    access?.assertWallet(addressForClaim(buyer));
  };
  const state=partyVetState(store,wallet.claim);
  // The retained-scope reader is the one given at construction, or the one bound once before the first request.
  let readRetainedScope=retainedScope,requested=false;
  const sellerPresentedBy=listing.seller.identity.presentedBy;
  const ownTerms=t=>Boolean((!orchestrator||purchaseSupport(listing).supported)&&t?.listingPin&&t.price&&same(t.listingPin,listingPin(listing))&&t.seller===wallet.claim&&t.payee===addressForClaim(wallet.claim)&&same(t.price,purchaseSupport(listing).price));
  const contexts=new Map(),invocations=[],vets=new Map(),running=new Map(),drops=new Set(),releasing=new Map();
  // The explicit Vet resumes running now, by job id; a release or sweep of the job revokes them (evict).
  const resumes=new Map();
  const rememberInvocation=value=>{invocations.push(value);if(invocations.length>INVOCATION_DIAGNOSTIC_LIMIT)invocations.shift();};
  const verifier={isSignerAuthorized:(_artifact,signature)=>signature.signer===wallet.claim,resolvePublicKey:(signature)=>signature.signer===wallet.claim?signature.signer:null,verify:({signedBytes,signature})=>verifyComponent({signedBytes,signature})};
  // This profile admits a parsed single-claim bundle before Vet and invokes no
  // credential parser. No valid CVR here can have the solely counterparty-
  // malformed-presentation cause; never infer that exception from seller text.
  const nonPass = record => ({ disposition:'rejected', code:'party_vet_non_pass',
    errorClass:vetPhaseFailureClass(record.overallDecision),
    reason:`${record.evaluatedParty === listing.seller.identity.presentedBy ? 'seller' : 'buyer'} Vet decision: ${record.overallDecision}` });
  // counterparty is a buyer-owned capability, not a seller signing adapter.
  // Its issuer must retain and consume its challenge before evaluating this
  // exact presentation. The seller independently authenticates the returned CVR.
  const counterpartyReady = () => counterparty && ['issueChallenge','readRecord','evaluate'].every(key=>typeof counterparty[key]==='function');
  // Capabilities must bound wire bytes before decoding. Independently bound
  // their returned representation and deadline, including a stalled callback.
  // A buyer evaluation may legitimately hold its one-use nonce for this whole
  // deadline while it signs its record.
  const COUNTERPARTY_TIMEOUT_MS=10000,CHALLENGE_MARGIN_MS=COUNTERPARTY_TIMEOUT_MS+5000;
  // The buyer checks on its own clock up to one call deadline after send.
  // Allow 5 seconds of clock skew: a consumed rejected nonce cannot rotate.
  // Delivery beyond the call deadline is outside this seller's control.
  // How long a challenge can still be used, in milliseconds; negative when it cannot.
  const challengeLeftMs=challenge=>{
    const end=joined ? challenge?.until ?? challenge?.expiresAt : challenge?.expiresAt;
    return Number.isSafeInteger(end)?end-now()-CHALLENGE_MARGIN_MS:-1;
  };
  const usableChallenge=challenge=>challengeLeftMs(challenge)>=0;
  const callCounterparty = async(method,input,{signal,timeoutMs=COUNTERPARTY_TIMEOUT_MS}={})=>{
    if(!counterpartyReady())fail('counterparty_vet_required','a buyer verifier and its challenge ledger are required');
    const controller=new AbortController(),maxBytes=65536;
    if(signal?.aborted)throw closed();
    const abort=()=>controller.abort(signal.reason);
    signal?.addEventListener('abort',abort,{once:true});
    let timer;
    try{
      const timeout=new Promise((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(new DOMException('counterparty deadline expired','TimeoutError'));},timeoutMs);});
      const value=await Promise.race([Promise.resolve().then(()=>counterparty[method](clone(input),{signal:controller.signal,maxBytes,timeoutMs})),timeout]);
      // A genuine Uint8Array from another JavaScript realm does not pass
      // instanceof; the Node brand check is the same one admitRawJson uses.
      if(nodeTypes.isUint8Array(value))return admitRawJson(value,{maxBytes});
      let budget=maxBytes;
      const text=JSON.stringify(value,(key,member)=>{
        budget-=Buffer.byteLength(key)+(typeof member==='string'?Buffer.byteLength(member):8);
        if(budget<0)throw new RangeError('counterparty reply exceeds byte budget');
        return member;
      });
      return admitRawJson(Buffer.from(text),{maxBytes});
    }catch(cause){fail('counterparty_vet_unavailable',`counterparty ${method} failed`,cause);}
    finally{clearTimeout(timer);signal?.removeEventListener('abort',abort);controller.abort();}
  };
  const strictRecord = (record, {jobId,bundle,requirement,authority,pin,claims}) => verifyCompositeVerificationRecord(record,
    {jobId,evaluatedParty:bundle.presentedBy,bundleHash:identityBundleHash(bundle),requirement,verifier:authority,freshness:[],dealSpecific:[],
      ...(pin ? {presence:{bundle,sessionRecipeRegistrySnapshotHash:pin}} : {})},
    pin ? presenceChecks(joined.deps,pin,bundle,claims) : joined?.deps??{nowMs:now,resolve:async()=>null,resolveRecipe:async()=>null,isRecipeSignerAuthorized:()=>false,isVerifyResultSignerAuthorized:()=>false,
      resolvePublicKey:signature=>sameCanonicalClaimIdentity(signature.signer,authority)?authority:null,verify:verifier.verify,verifyAuthorityAttestation:()=> 'unresolved'});
  const validReceipt = async (read,logicalAddress,artifact,authority,{fresh=false}={}) => read?.status==='present'
    && read.receipt?.state==='finalized' && read.receipt?.observationDisposition==='established'
    && await anchor.verifyReceipt({logicalAddress,artifact,artifactKind:'CompositeVerificationRecord',receipt:read.receipt,verifier:authority,fresh})==='valid';
  const unattempted=(read,request)=>read?.status==='unattempted'
    && sameCanonicalClaimIdentity(read.issuer,request.buyer) && read.jobId===request.jobId
    && read.bundleHash===identityBundleHash(request.identityBundle)
    && read.requirementHash===sha256Hex(canonicalize(request.requirement));
  // A read-only wallet receipt can recover an interrupted signer, never grant
  // permission to sign again. Remote adapters bound wire bytes before returning.
  // Answers the signature, or null when the wallet says, with this exact
  // identity, that it never signed it and never will under that reservation.
  async function readPresentationSignature(request) {
    if(typeof wallet.reconcilePresentationSignature!=='function')presentationUnknown('the seller presentation signer outcome requires wallet reconciliation');
    const controller=new AbortController();let timer,receipt;
    try{
      const deadline=new Promise((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(new DOMException('presentation signature lookup deadline expired','TimeoutError'));},PRESENTATION_LOOKUP_TIMEOUT_MS);});
      const raw=await Promise.race([Promise.resolve().then(()=>wallet.reconcilePresentationSignature(Object.freeze({...request}),{
        signal:controller.signal,maxBytes:PRESENTATION_LOOKUP_MAX_BYTES,timeoutMs:PRESENTATION_LOOKUP_TIMEOUT_MS,
      })),deadline]);
      // A genuine view from another realm does not pass instanceof; the Node
      // brand check is the same one admitRawJson uses.
      if(!nodeTypes.isUint8Array(raw))throw new TypeError('wallet signature lookup must return bounded raw JSON bytes');
      const {status,signature,...identity}=admitRawJson(raw,{maxBytes:PRESENTATION_LOOKUP_MAX_BYTES});
      receipt={status,signature,matches:same(identity,request)};
    }catch(cause){presentationUnknown('seller presentation signature reconciliation failed',cause);}
    finally{clearTimeout(timer);controller.abort();}
    const {status,signature,matches}=receipt,answered=status==='signed'?signature!==undefined:status==='unsigned'&&signature===undefined;
    if(!answered||!matches)presentationUnknown('the wallet has no matching seller presentation receipt');
    return status==='unsigned'?null:signature;
  }
  function verifiedPresentation(kept,signature) {
    try{return attachIdentityPresentation({bundle:kept.bundle,bundleHash:identityBundleHash(kept.bundle)},signature);}
    catch(cause){presentationUnknown('the seller presentation signature does not authenticate the retained bytes',cause);}
  }
  function retainedPresentation(kept) {
    if(!kept?.bundle)presentationUnknown('the retained seller presentation bundle is missing');
    const signing=kept.signing;
    if(kept.bundle.presentedBy!==wallet.claim)presentationUnknown('the retained presentation does not belong to the seller');
    if(signing&&signing.signedBytes!==presentationBytes(kept.bundle))presentationUnknown('the retained seller presentation bytes changed');
    if(!kept.bundle.presentation)return null;
    const proof=kept.bundle.presentation;
    if(proof.kind!=='per-claim'||proof.signatures?.length!==1||proof.signatures[0]?.ref!==wallet.claim
      ||(signing&&(signing.state!=='complete'||signing.signature!==proof.signatures[0].signature)))presentationUnknown('the retained seller presentation outcome is inconsistent');
    // Verification re-encodes the signature; an older row may keep the wallet's
    // own encoding, and the retained bundle is what later steps compare against.
    verifiedPresentation(kept,proof.signatures[0].signature);
    return clone(kept.bundle);
  }
  // Puts a reservation the signer never used back to prepared, only while the
  // row still holds that exact pending reservation.
  const restorePrepared=(job,reservation)=>state.update(job.jobId,current=>{
    if(!liveJob(current,job))fail('binding-changed','seller presentation binding changed');
    const other=current.presentation;
    if(other?.signing?.state!=='pending'||other.signing.reservation!==reservation)fail('binding-changed','seller presentation signing reservation changed; it was not restored');
    current.presentation={...other,signing:{state:'prepared',signedBytes:other.signing.signedBytes}};return current;
  });
  // The error to throw after a reservation the signer never used: the cause
  // itself once restored, or one that says the reservation stays held.
  async function restoredOrHeld(job,reservation,error) {
    try{await restorePrepared(job,reservation);return error;}
    catch(cause){return Object.assign(new AggregateError([error,cause],'the seller presentation reservation could not be restored; it stays held',{cause}),{code:'indeterminate'});}
  }
  // The checks before the signer run again after the reservation (the purchase
  // or the challenge may have ended while it was written); a failing check, a
  // pass refusal before the wallet is called, or the wallet's definitive
  // refusal, restores the reservation: nothing was signed. The signature is
  // made in a pass of runCreate and retained under the reservation's operation.
  // Only a two-sided order (`binding.directed`) waits longer for the wallet's place; that wait ends when the challenge can no longer be used.
  async function signUnderReservation(job,kept,request) {
    try{
      guard(job,'seller presentation');await authorizeEffect(job);
      if(!usableChallenge(kept.challenge))fail('seller_challenge_expired','seller challenge expired before presentation');
      guard(job,'seller presentation');
    }catch(error){throw await restoredOrHeld(job,request.reservation,error);}
    let called=false;
    const signValue=async()=>{
      called=true;
      const raw=await wallet.signBytes(Buffer.from(request.signedBytes,'hex'),request);
      return typeof raw==='string'?raw:Buffer.from(raw).toString('base64url');
    };
    const pass=vetCreatePass(job);
    if(job.binding.directed===true){
      const {currentAuthorization}=pass;
      const waitEnd={inMs:challengeLeftMs(kept.challenge),error:()=>Object.assign(new Error('seller challenge expired while the presentation waited for the wallet'),{code:'seller_challenge_expired'})};
      pass.currentAuthorization=()=>{if(!usableChallenge(kept.challenge))throw waitEnd.error();return currentAuthorization();};
      pass.twoSided=true;
      pass.waitEnd=waitEnd;
    }
    try{return await signRetainedInPass({runCreate,operationId:`presentation-${request.reservation}`,lane:`job-${job.jobId}`,...pass},signValue);}
    catch(error){throw !called||DEFINITIVE_REFUSAL_CODES.has(error?.code)?await restoredOrHeld(job,request.reservation,error):error;}
  }
  async function signPresentation(job,kept) {
    const completed=retainedPresentation(kept);if(completed)return completed;
    if(!kept.signing||!['prepared','pending'].includes(kept.signing.state))presentationUnknown('the unsigned seller presentation has no safe signing reservation');
    let mine=false;
    if(kept.signing.state==='prepared'){
      if(!usableChallenge(kept.challenge))fail('seller_challenge_expired','seller challenge expired before presentation');
      // Nothing is reserved yet: a failing check here leaves the row prepared.
      guard(job,'seller presentation');await markWrite(job);await authorizeEffect(job);
      if(!usableChallenge(kept.challenge))fail('seller_challenge_expired','seller challenge expired before presentation');
      const expected=kept,reservation=randomUUID();
      kept=(await state.update(job.jobId,current=>{
        if(!liveJob(current,job))fail('binding-changed','seller presentation binding changed');
        if(!same(current.presentation,expected))return undefined;
        current.presentation.signing={...expected.signing,state:'pending',reservation};mine=true;return current;
      })).presentation;
      const raced=retainedPresentation(kept);if(raced)return raced;
    }
    if(kept.signing?.state!=='pending'||typeof kept.signing.reservation!=='string'||!kept.signing.reservation)presentationUnknown('the seller presentation reservation is unavailable');
    const request=Object.freeze({jobId:job.jobId,signer:wallet.claim,reservation:kept.signing.reservation,signedBytes:kept.signing.signedBytes});
    let signature=mine?await signUnderReservation(job,kept,request):await readPresentationSignature(request);
    if(signature===null){
      // The wallet says this reservation never signed: ask again from the
      // row, which replaces an expired challenge and otherwise signs once.
      const restored=await restorePrepared(job,request.reservation);
      return joined ? signPresentation(job,restored.presentation) : sellerSession(job);
    }
    const bundle=verifiedPresentation(kept,signature);
    signature=bundle.presentation.signatures[0].signature;
    const saved=await state.update(job.jobId,current=>{
      if(!liveJob(current,job))fail('binding-changed','seller presentation binding changed');
      const other=current.presentation;
      if(!other||!same(other.challenge,kept.challenge)||identityBundleHash(other.bundle)!==identityBundleHash(kept.bundle)
        ||other.signing?.reservation!==request.reservation||other.signing?.signedBytes!==request.signedBytes)fail('binding-changed','seller presentation signing reservation changed');
      if(other.signing.state==='complete'){
        if(!same(other.bundle,bundle)||other.signing.signature!==signature)fail('conflict','seller presentation signature outcome changed');
        return undefined;
      }
      if(other.signing.state!=='pending')fail('binding-changed','seller presentation signing outcome changed');
      current.presentation={...other,bundle,signing:{...other.signing,state:'complete',signature}};return current;
    });
    return retainedPresentation(saved.presentation);
  }
  // The buyer's ledger answers indeterminate while another provider has
  // consumed the challenge but has not retained its result yet. Retry that
  // authoritative read for the counterparty's whole permitted evaluation
  // interval; a winning evaluation may hold its record signature until that
  // deadline. Any record it returns is still strictly verified by the caller.
  // A purchase that closes meanwhile is not read again: it rejects not-pending.
  const READ_POLL_MS=25;
  async function readRecordSettled(job,request) {
    const deadline=monotonicNow()+COUNTERPARTY_TIMEOUT_MS;
    for(;;){
      const read=await callCounterparty('readRecord',request);
      if(read?.status!=='indeterminate'||monotonicNow()>=deadline)return read;
      guard(job,'further Vet record read');
      await sleep(READ_POLL_MS);
      guard(job,'further Vet record read');
    }
  }
  // The issuance intent: stored in the job row before the verifier is asked and sent as its
  // idempotency key, so a retry after a lost answer or a lost presentation save asks for the
  // same challenge instead of issuing another. `replaces` is the expired challenge a fresh one
  // is wanted for; an intent made for another replacement is stale and gets a new key.
  async function issuanceKey(job,expired) {
    const replaces=expired?.challenge.sessionNonce??null;
    const row=await state.update(job.jobId,current=>{
      if(!liveJob(current,job))fail('binding-changed','seller presentation binding changed');
      if(current.issuance?.replaces===replaces)return undefined;
      return{...current,issuance:{key:randomUUID(),replaces}};
    });
    return row.issuance.key;
  }
  // An answer that expired before it was retained was never presented, so the next attempt may ask anew.
  const releaseIssuance=(job,key)=>state.update(job.jobId,current=>{
    if(!liveJob(current,job)||current.issuance?.key!==key)return undefined;
    return without(current,'issuance');
  });
  async function sellerSession(job) {
    const retained=await state.read(job.jobId);
    if(!retained?.binding||!same(retained.binding,job.binding))fail('binding-changed','seller presentation binding changed');
    // A retained buyer-issued record is replayed without the buyer's ledger. An
    // unfinished job still needs its verifier first: resuming a retained
    // presentation must not sign it, or anchor the buyer CVR, before the
    // missing capability is discovered.
    if(!retained?.counterpartyRecord&&!counterpartyReady())
      fail('counterparty_vet_required','a buyer verifier and its challenge ledger are required');
    let kept=retained?.presentation;
    let expired=null;
    // A retained buyer-issued record already proves what happened; a finished
    // job must not depend on the buyer's ledger staying reachable.
    // A pending signer must reconcile its exact reservation, even after expiry.
    if(kept&&!usableChallenge(kept.challenge)&&!retained?.counterpartyRecord
      &&(kept.bundle.presentation||kept.signing?.state==='prepared')){
      const request={jobId:job.jobId,buyer:job.binding.buyerIdentityBundle.presentedBy,seller:wallet.claim,identityBundle:kept.bundle,requirement:SELLER_REQUIREMENT};
      const read=await readRecordSettled(job,request);
      // An expired presentation cannot be evaluated, signed or not. A result
      // already retained for it is still reused as-is (produceSeller reads and
      // verifies it); an exact unused outcome lets a fresh challenge replace
      // the presentation. Anything else is uncertainty and must hold. An
      // unsigned presentation can never have produced a result.
      if(!unattempted(read,request)){
        if(!kept.bundle.presentation||read?.status!=='present')fail('seller_vet_reconciliation_required','the expired seller challenge has no authoritative unused outcome');
      }else{expired=kept;kept=null;}
    }
    if(!kept){
      if(!counterpartyReady()) fail('counterparty_vet_required','a buyer verifier and its challenge ledger are required');
      const buyer=job.binding.buyerIdentityBundle.presentedBy;
      // Challenge issuance must check the durable lifecycle and purchase state.
      await authorizeEffect(job);
      const idempotencyKey=await issuanceKey(job,expired);
      const challenge=await callCounterparty('issueChallenge',{jobId:job.jobId,buyer,seller:wallet.claim,idempotencyKey});
      if(!sameCanonicalClaimIdentity(challenge?.issuer,buyer) || challenge?.jobId!==job.jobId || !sameCanonicalClaimIdentity(challenge?.seller,wallet.claim)
        // SN-2 sets only a floor for an issued challenge: at least 32
        // lowercase-hex characters, with no upper bound.
        || typeof challenge.sessionNonce!=='string' || !/^[a-f0-9]{32,}$/.test(challenge.sessionNonce)) fail('seller_challenge_invalid','buyer challenge is not bound to this session');
      if(!usableChallenge(challenge)){await releaseIssuance(job,idempotencyKey);fail('seller_challenge_invalid','buyer challenge expired before it was retained');}
      if(expired&&challenge.sessionNonce===expired.challenge.sessionNonce)fail('seller_challenge_reused','the expired seller challenge cannot be issued again');
      const identity=without(listing.seller.identity,'presentation');
      const value={challenge:clone(challenge),bundle:{...identity,presentedAt:now(),sessionNonce:challenge.sessionNonce}};
      value.signing={state:'prepared',signedBytes:presentationBytes(value.bundle)};
      // The challenge was issued while the purchase was pending; if it closed
      // during that await, drop it instead of retaining a presentation for a
      // purchase that cannot proceed.
      const openState=job.open();
      if(openState!==true)fail('not-pending',`the purchase is no longer pending (${typeof openState==='string'?openState:'its check gave no answer'}); the seller challenge was not retained`);
      kept=(await state.update(job.jobId,(current,rows)=>{
        // Claim the nonce in the job row, under the store transaction. It is
        // retained across restarts and released with the ended purchase.
        if(rows().some(([,row])=>row.jobId!==job.jobId && row.writer===wallet.claim
          && sameCanonicalClaimIdentity(row.presentation?.challenge?.issuer,buyer)
          && row.presentation.challenge.sessionNonce===challenge.sessionNonce))
          fail('seller_challenge_reused','buyer challenge was already presented for another job');
        if(!liveJob(current,job)) fail('binding-changed','seller presentation binding changed');
        if(current.presentation&&(!expired||!same(current.presentation,expired)))return undefined;
        if(current.counterpartyRecord)fail('seller_vet_reconciliation_required','the seller challenge already has a retained record');
        return {...without(current,'issuance'),presentation:value};
      })).presentation;
    }
    return clone(await signPresentation(job,kept));
  }
  const requirementOf=bundle=>bundle.presentedBy===wallet.claim?SELLER_REQUIREMENT:listing.buyerRequirement;
  // A Vet kept in memory for a retry is read back from the anchor again before it is reused. In the
  // orchestrator mode the readback is also strictly verified for the party's exact bundle and requirement.
  async function vetAnchored({recordRef,record},bundle) {
    const logicalAddress=recordRef.anchor.locator,read=await anchor.readRetained({logicalAddress,artifactKind:'CompositeVerificationRecord',fresh:true},PASSIVE_RETAINED_READ);
    return read.status==='present'&&contentHash(read.artifact)===recordRef.contentHash
      &&(!orchestrator||(await strictRecord(read.artifact,{jobId:record.jobId,bundle,requirement:requirementOf(bundle),authority:wallet.claim})).status==='valid')
      &&await validReceipt(read,logicalAddress,read.artifact,wallet.claim);
  }
  // Another provider instance may consume the one-use challenge first. After a
  // failed evaluate the buyer is asked again; only a retained record is taken,
  // and it is verified like any other. A nonce still consumed with no record
  // after the whole evaluation interval is in progress, not terminally lost.
  async function evaluateOrReadRetained(job,request) {
    try{return await callCounterparty('evaluate',request);}
    catch(error){
      const retained=await readRecordSettled(job,request).catch(()=>null);
      if(retained?.status==='present')return retained.record;
      if(retained?.status==='indeterminate')fail('indeterminate','the counterparty evaluation has no authoritative outcome yet',error);
      throw error;
    }
  }
  async function produceSeller(job) {
    const identityBundle=await sellerSession(job),authority=job.binding.buyerIdentityBundle.presentedBy;
    const logicalAddress=compositeVerificationAddress(job.jobId,wallet.claim);
    const retainedRow=await state.read(job.jobId);
    let record=retainedRow?.counterpartyRecord;
    // A replaced presentation cannot borrow or skip the retained lifetime check.
    if(!record&&!same(retainedRow?.presentation?.bundle??null,identityBundle))
      fail('binding-changed','the seller presentation changed before evaluation');
    if(!record){
      guard(job,'counterparty Vet');
      const request={jobId:job.jobId,buyer:authority,seller:wallet.claim,identityBundle,requirement:SELLER_REQUIREMENT};
      // Buyer retains its result before answering evaluate. A lost seller save
      // reads that result; only an exact, authoritative unattempted nonce may
      // start evaluation. Absence/unknown never authorizes another consumption.
      const retained=await readRecordSettled(job,request);
      if(retained?.status==='present')record=retained.record;
      else if(unattempted(retained,request)){
        await authorizeEffect(job);
        if(!usableChallenge(retainedRow.presentation.challenge))
          fail('seller_challenge_expired','seller challenge expired before evaluation');
        // The ledger read is awaited. A purchase cancelled meanwhile starts no
        // evaluation: its one-use challenge would otherwise be consumed and a
        // record signed after the purchase closed.
        guard(job,'counterparty Vet');
        record=await evaluateOrReadRetained(job,request);
      }
      else fail('seller_vet_reconciliation_required','the buyer nonce ledger has no authoritative outcome');
      const strict=await strictRecord(record,{jobId:job.jobId,bundle:identityBundle,requirement:SELLER_REQUIREMENT,authority});
      if(!sameCanonicalClaimIdentity(record?.signature?.signer,authority) || strict.status!=='valid') fail('seller_vet_invalid',`buyer-issued seller Vet failed strict verification: ${strict.status}:${strict.code}`);
      await state.update(job.jobId,current=>{
        if(!liveJob(current,job)) fail('binding-changed','counterparty Vet binding changed');
        if(current.counterpartyRecord){if(!same(current.counterpartyRecord,record))fail('conflict','counterparty returned another Vet record');return undefined;}
        // Another provider may replace an expired presentation while this
        // evaluation runs. The record already names the old bundle hash, so
        // pinning it to another challenge's presentation would wedge the job:
        // retry against the presentation that is actually retained.
        if(!current.presentation?.bundle || identityBundleHash(current.presentation.bundle)!==identityBundleHash(identityBundle))
          fail('binding-changed','the seller presentation changed while its Vet was evaluated');
        return {...current,counterpartyRecord:clone(record)};
      });
    }
    const strict=await strictRecord(record,{jobId:job.jobId,bundle:identityBundle,requirement:SELLER_REQUIREMENT,authority});
    if(!sameCanonicalClaimIdentity(record?.signature?.signer,authority) || strict.status!=='valid')fail('seller_vet_invalid','retained seller Vet is not authenticated by the buyer');
    if(record.overallDecision!=='pass')return {refused:nonPass(record)};
    // The native anchor caches verified readbacks briefly, and that cache is
    // per provider instance. Returning success on a repeat therefore needs a
    // fresh read and a fresh receipt verification, not cached evidence.
    let read=await anchor.readRetained({logicalAddress,artifactKind:'CompositeVerificationRecord',fresh:true},PASSIVE_RETAINED_READ);
    if(read.status!=='present'){
      guard(job,'counterparty anchor');await markWrite(job);
      read=await anchor.publish({logicalAddress,artifact:record,artifactKind:'CompositeVerificationRecord',verifier:authority,authorize:()=>authorizeEffect(job),authorizeSigning:authorizeSigningFor(job),awaitInclusion:true,...vetCreatePass(job)});
      // A returned refusal and an unknown submission are different outcomes:
      // keep the anchor's own reason and its retryable/terminal class.
      if(read?.status!=='present'){
        const outcome=writerCode(null,read);
        if(outcome==='indeterminate')fail('indeterminate','seller Vet publication is not known yet',read);
        fail('seller_vet_receipt_invalid',`seller Vet publication was ${outcome}`,read);
      }
    }
    if(contentHash(read.artifact??{})!==contentHash(record) || !await validReceipt(read,logicalAddress,record,authority,{fresh:true}))fail('seller_vet_receipt_invalid','seller Vet has no verified finalized anchor receipt');
    const recordRef={anchor:{kind:'storage-program',locator:logicalAddress},contentHash:contentHash(record),signer:authority};
    rememberInvocation({evaluatedParty:wallet.claim,recordRef:clone(recordRef),receipt:clone(read.receipt),record:clone(record),strictStatus:strict.status});
    return {record,recordRef,identityBundle};
  }
  // Marks the job durably before its first signature or anchor intent; from
  // then on its binding is kept, because a write may exist.
  // These capabilities need the admission store, which opens after the provider.
  let joined = null;
  function bindCounterparty(ports) {
    if (requested || orchestrator || counterparty || joined) throw new TypeError('the buyer verifier cannot be bound');
    const { directedVet, endCheck, prepareSellerAnswer, checkAnswer, otherSide, possibleRequirements,
      expectedEvaluations, BASE_REQUIREMENT, signedRecord, receiptOf, deps } = ports;
    if (!BASE_REQUIREMENT || !deps || ![directedVet?.saved, directedVet?.finish, endCheck, prepareSellerAnswer, checkAnswer,
      otherSide, possibleRequirements, expectedEvaluations, signedRecord, receiptOf, ports.counterparty?.issueChallenge,
      ports.counterparty?.readRecord, ports.counterparty?.evaluate].every(fn => typeof fn === 'function'))
      throw new TypeError('the two directions need their checks and records');
    // Both the fresh answer and the retained answer came from the evaluator.
    // Only receiptOf can establish chain evidence. The local decision was made
    // with the authenticated registry for this job: the evaluator supplies
    // neither the pin nor proof of our claims.
    const buyerCopies = async (rows, records, question, checks, receipt, pin, claims) => {
      if (!pin || !same(question.presented.for, question.evaluation)) throw unsettled();
      return otherSide(rows, records.map(record => ({ from: 'evaluator', record })),
        { ...question, sessionRecipeRegistrySnapshotHash: pin },
        presenceChecks(checks, pin, question.presented.bundle, claims), receipt);
    };
    joined = Object.freeze({ ...ports, otherSide: buyerCopies });
    counterparty = ports.counterparty;
  }
  async function readPresentation(job) {
    const row = await state.read(job.jobId);
    if (!liveJob(row, job)) fail('binding-changed', 'seller presentation binding changed');
    return row.presentation ?? null;
  }
  const savePreparedPresentation = async (job, { challenge, bundle, signedBytes }) => {
    const bytes = Buffer.from(signedBytes).toString('hex');
    if (bytes !== presentationBytes(bundle)) fail('binding-changed', 'the seller presentation bytes changed');
    const saved = await state.update(job.jobId, (current, rows) => {
      if (!liveJob(current, job)) fail('binding-changed', 'seller presentation binding changed');
      if (current.presentation) return undefined;
      guard(job, 'seller presentation');
      if (rows().some(([, row]) => row.jobId !== job.jobId && row.writer === wallet.claim
        && sameCanonicalClaimIdentity(row.presentation?.challenge?.for?.evaluator ?? row.presentation?.challenge?.issuer, challenge.for.evaluator)
        && row.presentation.bundle.sessionNonce === challenge.nonce))
        fail('seller_challenge_reused', 'buyer challenge was already presented for another job');
      delete current.issuance;
      return { ...current, presentation: { challenge, bundle, signing: { state: 'prepared', signedBytes: bytes } } };
    });
    return saved.presentation;
  };
  function evaluationFor(jobId, buyer) {
    const result = joined.expectedEvaluations({ job: jobId, parties: { buyer, seller: wallet.claim } },
      { buyerAboutSeller: joined.BASE_REQUIREMENT, sellerAboutBuyer: listing.buyerRequirement });
    if (!result.ok) throw unsettled();
    return result.evaluations.buyerAboutSeller;
  }
  function presenceChecks(checks, pin, expected, claims) {
    const controlled = ref => Array.isArray(claims) && claims.some(c => c.ref === ref && c.standing === CONTROL_PROVED);
    return {
      ...checks,
      isSessionRecipeRegistrySnapshotAuthenticated: hash => hash === pin,
      verifyIdentityPresentation: ({ bundle, bundleHash }) => same(bundle, expected)
        && identityBundleHash(bundle) === bundleHash && controlled(bundle.presentedBy),
      isPresentedClaimControlled: ({ bundle, claim }) => same(bundle, expected) && controlled(claim.ref),
    };
  }
  function savedPin({ jobId, binding }, own) {
    const bundle = binding.buyerIdentityBundle, pin = own?.registryHash;
    if (binding.directed !== true || own?.evaluator !== wallet.claim || own.body?.jobId !== jobId
      || own.body.evaluatedParty !== bundle.presentedBy || own.body.overallDecision !== 'pass'
      || own.body.bundleHash !== identityBundleHash(bundle) || own.body.requirementHash !== sha256Hex(canonicalize(listing.buyerRequirement))
      || typeof pin !== 'string' || !/^[0-9a-f]{64}$/.test(pin) || own.presence?.sessionRecipeRegistrySnapshotHash !== pin)
      throw unsettled();
    return pin;
  }
  function checkedCopy(side) {
    if (side?.state !== 'fetched') throw unsettled();
    const provenCopies = side.copies.filter(copy => copy.verification.status === 'valid' || copy.signed);
    if (provenCopies.length !== 1 || provenCopies[0].verification.status !== 'valid') throw unsettled();
    return provenCopies[0];
  }
  const proven = (record, receipt, writer) => receipt?.state === 'finalized'
    && receipt.logicalAddress === compositeVerificationAddress(record.jobId, record.evaluatedParty)
    && receipt.contentHash === contentHash(record) && sameCanonicalClaimIdentity(receipt.writer, writer);
  async function produceDirected(job, signal, attemptDeadlineMs) {
    const { jobId } = job, seller = wallet.claim, buyer = job.binding.buyerIdentityBundle.presentedBy;
    const { directedVet, endCheck, signedRecord } = joined;
    let own;
    try { own = await directedVet.saved(seller, jobId); }
    catch (error) {
      if (error?.code !== 'vet.record_changed') throw error;
      own = null;
    }
    const decision = own?.body?.overallDecision;
    if (decision !== 'pass') {
      if (own === null || ['fail', 'indeterminate', 'error'].includes(decision)) endCheck(jobId, { sign: own !== null });
      return { disposition: 'indeterminate', reason: 'our check of the buyer did not pass' };
    }
    const pin = savedPin(job, own);
    await markWrite(job);
    await authorizeEffect(job);
    const questionController = new AbortController();
    const forwardAbort = () => questionController.abort(signal.reason);
    if (signal?.aborted) questionController.abort(signal.reason);
    else signal?.addEventListener('abort', forwardAbort, { once: true });
    const questionSignal = questionController.signal;
    const questionJob = { ...job, open: () => (questionSignal.aborted ? false : job.open()) };
    const call = (method) => (input, options) => callCounterparty(method, input, options ?? { signal: questionSignal });
    const writeTask = (async () => {
      let finished;
      try { finished = await directedVet.finish(seller, jobId); }
      catch (error) {
        if (error?.code !== 'vet.record_changed') {
          questionController.abort(error);
          throw error;
        }
        finished = null;
      }
      if (finished === null || !same(own.body, finished.body) || own.operationId !== finished.operationId) {
        questionController.abort();
        return { unavailable: true };
      }
      try {
        if (savedPin(job, finished) !== pin) throw unsettled();
        const record = signedRecord(finished);
        if (!record || record.jobId !== jobId || record.evaluatedParty !== buyer || record.bundleHash !== identityBundleHash(job.binding.buyerIdentityBundle)
          || !proven(record, finished.receipt, seller)) throw unsettled();
        return { unavailable: false, record };
      } catch (error) {
        questionController.abort(error);
        throw error;
      }
    })();
    const questionTask = (async () => runSellerCounterpartyFlow({
      ...joined, job: questionJob, pin, signal: questionSignal, attemptDeadlineMs, monotonicNow, now, vetRows: store, evaluation: evaluationFor(jobId, buyer),
      identity: listing.seller.identity, requirement: joined.BASE_REQUIREMENT, state: { readPresentation, savePreparedPresentation },
      counterparty: { issueChallenge: call('issueChallenge') }, readRecord: call('readRecord'), evaluate: call('evaluate'),
      signPresentation, usableChallenge, authorizeEffect, guard, releaseIssuance, issuanceKey, unattempted,
    }))();
    let writeResult, questionResult;
    try {
      [writeResult, questionResult] = await Promise.allSettled([writeTask, questionTask]);
    } finally {
      signal?.removeEventListener('abort', forwardAbort);
    }
    if (writeResult.status === 'rejected') throw writeResult.reason;
    if (writeResult.value.unavailable) {
      endCheck(jobId, { sign: false });
      return { disposition: 'indeterminate', reason: 'our saved check is unavailable' };
    }
    if (questionResult.status === 'rejected') throw questionResult.reason;
    const { record } = writeResult.value;
    const { signedBundle, side } = questionResult.value;
    const copy = checkedCopy(side), other = copy.verification.record;
    if (!proven(other, copy.receipt, buyer)) throw unsettled();
    await state.update(jobId, current => {
      if (!liveJob(current, job) || !same(current.presentation?.bundle, signedBundle)) fail('binding-changed', 'seller presentation changed');
      guard(job, 'context');
      if (current.counterpartyRecord && (!same(current.counterpartyRecord, other) || !same(current.directedRecord, record)))
        fail('conflict', 'the retained records changed');
      return { ...current, directedRecord: record, counterpartyRecord: other };
    });
    return { side, pin };
  }
  async function directedProof(row, expected, produced) {
    if (row.binding.directed !== true || row.binding.scope.jobId !== row.jobId
      || !same(row.binding, bindingFor(row.binding.scope, row.binding.buyerIdentityBundle))) throw unsettled();
    const bundle = row.binding.buyerIdentityBundle, buyer = bundle.presentedBy;
    const { presented, claims } = joined.checkAnswer(expected.sellerBundle, row.presentation.challenge);
    const evaluation = evaluationFor(row.jobId, buyer);
    const question = buyerQuestion(expected.seller, evaluation, joined.BASE_REQUIREMENT, presented, joined.possibleRequirements);
    const own = await joined.directedVet.saved(wallet.claim, row.jobId);
    const pin = savedPin(row, own);
    if (!same(presented.for, evaluation) || (produced && produced.pin !== pin)) throw unsettled();
    const copy = checkedCopy(produced?.side ?? await joined.otherSide(store, [expected.seller], question, joined.deps, joined.receiptOf, pin, claims));
    if (!own || !same(joined.signedRecord(own), expected.buyer) || !proven(expected.buyer, own.receipt, wallet.claim)
      || !same(copy.verification.record, expected.seller) || !proven(expected.seller, copy.receipt, buyer)) throw unsettled();
    // The keys name the evaluated party. Only the seller's write has a local CREATE.
    if (await anchor.verifyReceipt({ logicalAddress: own.receipt.logicalAddress, artifact: expected.buyer,
      artifactKind: 'CompositeVerificationRecord', receipt: own.receipt, verifier: wallet.claim, fresh: true }) !== 'valid') throw unsettled();

    // receiptOf rechecks the admitted buyer's CREATE from the signed checkpoint.
    // Only the read time can change, including its copy inside the encoded proof.
    const { decodeDemosAnchorReceiptProof, isAnchorReceipt } = await import('@kynesyslabs/dacs');
    function peerWrite(receipt) {
      if (!isAnchorReceipt(receipt) || !/^[0-9a-f]{64}$/.test(receipt.transactionRef.value)) throw unsettled();
      const proof = decodeDemosAnchorReceiptProof(receipt);
      if (proof.operation !== 'create') throw unsettled();
      delete proof.nativeRead.observedAt;
      return { ...without(receipt, 'observedAt'), evidence: proof };
    }
    try {
      const first = peerWrite(copy.receipt);
      const fresh = await joined.receiptOf(expected.seller);
      if (fresh?.from !== 'chain' || !proven(expected.seller, fresh.receipt, buyer) || !same(first, peerWrite(fresh.receipt))
        || fresh.receipt.observedAt < copy.receipt.observedAt) throw unsettled();
    } catch { throw unsettled(); }
    // The seller retained this buyer bundle (including its nonce) and checked its hash against its own record.
    const control = checkPresentation(bundle, { nonce: bundle.sessionNonce, for: { subject: buyer } });
    if (!control.ok) throw unsettled();
    return { requirement: question.requirement, pin, seller: claims, buyer: control.claims,
      receipts: { buyer: own.receipt, seller: copy.receipt }, presented };
  }
  async function markWrite(job) {
    await state.update(job.jobId,(current)=>{
      if(!liveJob(current,job))fail('context_released','the context job ended; no new effect is authorized');
      if(current.writeStarted)return undefined;
      current.writeStarted=true;
      return current;
    });
    job.writeStarted=true;
  }
  // The caller's purchase check, synchronous: a purchase no longer pending
  // starts no new write. A check that does not answer true at once refuses.
  function guard(job,what) {
    const open=job.open();
    if(open!==true)fail('not-pending',`the purchase is no longer pending (${typeof open==='string'?open:'its check gave no answer'}); no ${what} was made`);
  }
  // The check a wallet runs after its approval wait, right before it signs a record CREATE. The wallet signs
  // only on an immediate true, so it is the purchase check alone (authorizeEffect reads the durable row first).
  function authorizeSigningFor(job) {
    return ()=>{guard(job,'signature');return true;};
  }
  // A Vet CREATE's pass check is the same synchronous purchase check, asked last before it signs and before each
  // transmission. The durable row is read asynchronously, so it stays authorize's (awaited before the intent).
  const vetCreatePass=(job)=>({operationClass:'job-create',currentAuthorization:currentAuthorizationFor({held:authorizeSigningFor(job),revision:null})});
  // The durable lifecycle is shared by every provider, unlike job.open().
  async function authorizeEffect(job) {
    const row=await state.read(job.jobId);
    if(!liveJob(row,job))fail('context_released','the context job ended; no new effect is authorized');
    guard(job,'effect');return true;
  }
  // Whether the wallet's dispatch history shows that the retained Vet CREATE at the address may have left. A history that cannot
  // tell, a failed read and an anchor that lists none are false: only a write that may have left has an unknown outcome.
  async function mayHaveLeft(jobId,logicalAddress) {
    try{return (await anchor.withheldCreates({jobId,history:'earlier-possible'})).some(create=>create.artifactKind==='CompositeVerificationRecord'&&create.logicalAddress===logicalAddress);}
    catch{return false;}
  }
  // The SDK reports a writer failure only as "submission outcome is
  // indeterminate". The writer's cause is kept here as an allowlisted code
  // (the public log carries only its projection), and the failure starts with it. A
  // cause the SDK then recovered from by readback is cleared.
  async function produce({job,identityBundle,session,lease,role}) {
    const jobId=job.jobId,requirement=role==='buyer'?listing.buyerRequirement:SELLER_REQUIREMENT,address=compositeVerificationAddress(jobId,identityBundle.presentedBy);
    let writerCause=null,readFailed=false;
    const writerFailed=(error,out)=>{
      writerCause=writerCode(error,out);readFailed=false;
      for(let link=error,depth=0;link&&depth<8;link=link.cause,depth++)readFailed||=['timeout','unavailable'].includes(link.kind);
      log(`party-vet-writer: ${JSON.stringify(sellerDiagnostic('party_vet_writer_failed',{jobId,role,writerCause}))}\n`);
    };
    // The record time of the step being written ahead, while it runs.
    const clock={step:null};
    // Set by a callback that finds the written record's receipt not final yet.
    const wait={pending:false,terminal:false};
    // Preserve native uncertainty before SDK normalization. Definitive evidence
    // from any later fallback wins over an earlier unresolved observation.
    const anchorCall=async(work)=>{
      try{
        const out=await work();
        if(out==='indeterminate'||out?.status==='indeterminate'){
          wait.pending=true;throw Object.assign(new Error('Vet anchor evidence is not known yet'),{code:'indeterminate'});
        }
        if(out==='invalid'||out?.status==='rejected')wait.terminal=true;
        return out;
      }catch(error){
        if(RETRYABLE_ANCHOR_CODES.has(error?.code))wait.pending=true;else wait.terminal=true;
        throw error;
      }
    };
    // The step's log: what each source call returned or threw, kept at the callback boundary, before the status is
    // mapped to null, the verdict to a boolean or the error replaced by the SDK. Local refusal proofs the native
    // anchor establishes during the call make its entry a refusal; everything else a source error is only a source entry.
    let published=false;
    const observed=async(stage,work)=>{
      const proofs=[],phase=published?'recovery':'initial';
      if(stage==='publish')published=true;
      const cause=error=>proofs.length?{kind:'refusal',proof:proofs[0],cause:error?storedCause(error):{code:null}}:{kind:'source',status:null,cause:storedCause(error)};
      let out;
      try{out=await withNativeObservationEvidence(proof=>proofs.push(proof),work);}
      catch(error){durable.record(stage,phase,cause(error));throw error;}
      durable.record(stage,phase,proofs.length?cause(null):{kind:'returned',status:typeof out==='string'?out:out?.status??null});
      return out;
    };
    const anchorRead=(stage,work)=>anchorCall(()=>observed(stage,work));
    // A closure is the provider's own purchase check refusing; the error is rethrown unchanged.
    const closure=(stage,error)=>{if(error?.code==='not-pending')durable.record(stage,'local',{kind:'closure',cause:storedCause(error)});return error;};
    const guardAt=stage=>{try{guard(job,'signature');}catch(error){throw closure(stage,error);}};
    // Orchestrator mode: a cut anchor step is reconciled from the party's retained record (its
    // composite-submitting checkpoint) and the anchor itself. Finalized and strictly valid: complete
    // from that readback. An unsigned, released or provably unsent intent goes back to the guarded publisher.
    const reconcileAnchorStep=orchestrator?async({step,inputHash,checkpoints})=>{
      if(step!=='composite-anchor')return null;
      const submitting=Object.values(checkpoints).filter(value=>value.stage==='composite-submitting'&&value.record);
      if(submitting.length!==1)return null;
      const artifact=submitting[0].record;
      if(inputHash!==sha256Hex(canonicalize({logicalAddress:address,artifactHash:sha256Hex(canonicalize(artifact))})))fail('conflict','party Vet anchor evidence conflict');
      const out=await anchor.readRetained({logicalAddress:address,artifactKind:'CompositeVerificationRecord',fresh:true,proofOfNoIntent:true},PASSIVE_RETAINED_READ);
      if(isProvenUnsignedAbsence(out)||canContinueCreate(out)||isDeadRefusedCreate(out))return{};
      if(out?.status!=='present'||!await validReceipt(out,address,out.artifact,wallet.claim,{fresh:true}))return null;
      // The chain's own authenticated record at this address is not the retained one, or the retained one does not verify: a refusal, not a wait.
      if(!same(out.artifact,artifact)||(await strictRecord(artifact,{jobId,bundle:identityBundle,requirement,authority:wallet.claim})).status!=='valid')return{refused:true};
      return{value:{ref:{anchor:{kind:'storage-program',locator:out.receipt.nativeAddress},contentHash:contentHash(artifact),signer:wallet.claim},receipt:out.receipt}};
    }:undefined;
    const durable=durableOperationStore(state,job,role,{now,clock,wait,reconcile:reconcileAnchorStep});
    const sign=async(bytes)=>{
      let stored;
      try{guardAt('signing-before-mark');await markWrite(job);stored=await durable.writeAhead(bytes);await authorizeEffect(job);guardAt('signing-after-write-ahead');}
      catch(error){writerFailed(error);throw error;}
      // The purchase was read again just above, with no await before the
      // signer: one cancelled while the mark, the bytes or the durable row
      // were read signs nothing. A retained signature is replayed; an
      // interrupted reservation holds instead of calling the signer again.
      // The wallet is called in a pass of runCreate, right after the boundary's
      // final checks; a pass refusal comes before the mark, so the step knows
      // nothing was signed.
      if(stored)return stored;
      const walletSign=(message)=>{durable.markSignerCall();return wallet.signBytes(message);};
      const raw=await signInPass({runCreate,operationId:`vet-signature-${sha256Hex(bytes)}`,lane:`job-${jobId}`,...vetCreatePass(job)},walletSign,bytes);
      const signature=typeof raw==='string'?raw:Buffer.from(raw).toString('base64url');
      try{await durable.recordSignature(bytes,signature);}catch(error){writerFailed(error);throw error;}
      return signature;
    };
    const made=await partyVetCore({jobId,evaluatedParty:identityBundle.presentedBy,identityBundle,requirement,attempts:[]},{
      proxyFetch:async()=>{throw new Error('empty demo requirement cannot invoke a proxy');},nowMs:()=>clock.step?.generatedAt ?? now(),
      componentSigner:{algorithm:'ed25519',signer:wallet.claim,sign},
      anchorFinalizedArtifact:async({logicalAddress,artifact})=>{
        writerCause=null;
        let out;
        try{
          if(job.open()===true){
            // The anchor asks again under its key lock, right before it
            // stores the intent: a purchase cancelled meanwhile stores none
            // and sends nothing. The write mark is inside anchorCall, so a busy
            // store there is a retryable wait like a busy anchor journal.
            const authorize=async()=>{try{return await authorizeEffect(job);}catch(error){throw closure('anchor-authorize',error);}};
            out=await anchorCall(async()=>{await markWrite(job);return observed('publish',()=>anchor.publish({logicalAddress,artifact,artifactKind:'CompositeVerificationRecord',authorize,authorizeSigning:authorizeSigningFor(job),awaitInclusion:true,...vetCreatePass(job)}));});
          }else{
            // Readback only: a read never creates an intent.
            out=await anchorRead('publish',()=>anchor.read({logicalAddress,artifact,artifactKind:'CompositeVerificationRecord'},PASSIVE_RETAINED_READ));
            if(out.status==='absent')throw closure('anchor-before-publish',Object.assign(new Error('the purchase is no longer pending; no new Vet write was started'),{code:'not-pending'}));
          }
        }catch(error){writerFailed(error);throw error;}
        if(out.status!=='present'){wait.terminal=true;writerFailed(null,out);throw new Error(out.reason ?? 'Vet publication held');}
        return{ref:{anchor:{kind:'storage-program',locator:out.receipt.nativeAddress},contentHash:contentHash(artifact),signer:wallet.claim},receipt:out.receipt};
      },
      verifyFinalizedAnchor:async({logicalAddress,artifact,receipt})=>(await anchorRead('receipt',()=>anchor.verifyReceipt({logicalAddress,artifact,artifactKind:'CompositeVerificationRecord',receipt})))==='valid',
      readAnchoredJson:async(ref)=>{
        const out=await anchorRead('artifact',()=>anchor.readRetained({logicalAddress:address,artifactKind:'CompositeVerificationRecord'},PASSIVE_RETAINED_READ));
        if(out.status!=='present')return null;
        if(out.receipt.nativeAddress!==ref.anchor.locator||contentHash(out.artifact)!==ref.contentHash){wait.terminal=true;return null;}
        return out.artifact;
      },
      resolveFinalizedArtifact:async({logicalAddress,contentHash:hash})=>{
        const out=await anchorRead('lookup',()=>anchor.readRetained({logicalAddress,artifactKind:'CompositeVerificationRecord'},PASSIVE_RETAINED_READ));
        if(out.status!=='present')return null;
        if(contentHash(out.artifact)!==hash){wait.terminal=true;return null;}
        if(PENDING_RECEIPT_STATES.has(out.receipt?.state)){wait.pending=true;throw new Error(`the ${role} Vet receipt is not final yet`);}
        if(out.receipt?.state!=='finalized'||out.receipt?.observationDisposition!=='established')wait.terminal=true;
        writerCause=null;return{ref:{anchor:{kind:'storage-program',locator:out.receipt.nativeAddress},contentHash:hash,signer:wallet.claim},receipt:out.receipt};
      },
      operationStore:durable.operationStore,
      verifyIdentityPresentation:({bundle,signedBytes})=>{const proof=bundle.presentation?.kind==='per-claim'&&bundle.presentation.signatures.find((entry)=>entry.ref===bundle.presentedBy);return Boolean(proof&&verifyComponent({signedBytes,signature:{algorithm:'ed25519',signer:bundle.presentedBy,value:proof.signature}}));},
      componentVerifier:verifier,sessionEffectAuthority:{store:session,leaseToken:{owner:lease.owner,generation:lease.generation}},
    }).catch(async(error)=>{
      if(writerCause===null)throw error;
      const failure=new Error(`${role} Vet record write failed (${writerCause}: ${WRITER_CAUSES[writerCause]})`,{cause:error});
      if(writerCause==='indeterminate'&&await mayHaveLeft(jobId,address))throw Object.assign(failure,{vetWriteUnknown:true});
      // A failed or busy read before the job's first CREATE, with the anchor's proof that nothing was signed for it, refuses nothing.
      if(writerCause==='indeterminate'&&readFailed&&orchestrator&&role==='seller'
        &&await anchor.unsignedProof?.({logicalAddress:address,artifactKind:'CompositeVerificationRecord'}).catch(()=>null))failure.vetReadFailed=true;
      throw failure;
    });
    const strict=await verifyCompositeVerificationRecord(made.record,{jobId,evaluatedParty:identityBundle.presentedBy,bundleHash:identityBundleHash(identityBundle),requirement,verifier:wallet.claim,freshness:[],dealSpecific:[]},{nowMs:now,resolve:async()=>null,resolveRecipe:async()=>null,isRecipeSignerAuthorized:()=>false,isVerifyResultSignerAuthorized:()=>false,resolvePublicKey:verifier.resolvePublicKey,verify:verifier.verify,verifyAuthorityAttestation:()=> 'unresolved'});
    if(strict.status!=='valid')throw new Error(`party Vet closure failed: ${strict.status}:${strict.code}`);
    const logicalAddress=address,read=await anchor.readRetained({logicalAddress,artifactKind:'CompositeVerificationRecord'},PASSIVE_RETAINED_READ);
    if(read.status!=='present'||contentHash(read.artifact)!==contentHash(made.record)||!await validReceipt(read,logicalAddress,made.record,wallet.claim))throw new Error('party Vet native readback failed');
    const recordRef={anchor:{kind:'storage-program',locator:logicalAddress},contentHash:contentHash(made.record),signer:wallet.claim};
    if(made.record.overallDecision!=='pass')return{refused:nonPass(made.record)};
    rememberInvocation({evaluatedParty:identityBundle.presentedBy,recordRef:clone(recordRef),nativeRecordRef:clone(made.recordRef),receipt:clone(read.receipt),record:clone(made.record),strictStatus:strict.status});
    return{...made,recordRef};
  }
  // Binds the job durably before any Vet signature. The same binding resumes
  // its operation checkpoints; another binding replaces it only when no write
  // was ever started under it. Before a job's first binding, the anchor's
  // journal keys for its two CVRs are checked passively: an intent there with
  // no binding was written by an earlier server version, and the job is
  // quarantined for good (nothing is read back, signed or sent for it).
  // Answers 'bound', 'conflict' (bound to another binding), 'mode' (the same binding
  // under the other Vet mode, with writes started) or 'legacy'.
  const withoutMode=binding=>without(binding,'vetMode');
  const disposable=row=>!row.writeStarted&&!['selected','ended'].includes(row.lifecycle?.state);
  async function bind(job,addresses) {
    for(let tries=0;tries<3;tries+=1){
      const before=await state.read(job.jobId);
      const legacy=before?.binding||before?.quarantine?null:(await Promise.all(addresses.map((logicalAddress)=>anchor.hasIntent(logicalAddress)))).some(Boolean);
      let outcome='retry';
      await state.update(job.jobId,(current)=>{
        if(current?.lifecycle?.state==='ended')fail('context_released','the context job ended');
        if(current?.quarantine){outcome='legacy';return undefined;}
        if(current?.binding&&same(current.binding,job.binding)){outcome='bound';job.writeStarted||=current.writeStarted===true;return undefined;}
        if(current?.binding){
          if(!disposable(current)){outcome=current.writeStarted&&same(withoutMode(current.binding),withoutMode(job.binding))?'mode':'conflict';return undefined;}
          outcome='bound';
          return{binding:clone(job.binding),writeStarted:false,ops:freshOps(),seller:null};
        }
        // No binding now: bind only on a passive check made for this state.
        if(legacy===null)return undefined;
        outcome=legacy?'legacy':'bound';
        return legacy?{quarantine:LEGACY_PARTY_VET_STATE}:{binding:clone(job.binding),writeStarted:false,ops:freshOps(),seller:null};
      });
      if(outcome!=='retry')return outcome;
    }
    fail('indeterminate','the job\'s party Vet state kept changing; nothing was signed or sent');
  }
  // Only an unselected, unwritten row can be discarded after failure.
  const unbind=(job)=>state.update(job.jobId,current=>{
    if(!liveJob(current,job)||current.writeStarted)return undefined;
    return disposable(current)?null:{...current,ops:freshOps()}; // No effect started; retry prewrite failures under the kept selection.
  });
  const forget=(job)=>{if(vets.get(job.jobId)===job)vets.delete(job.jobId);};
  // One Vet run per job in this provider, bound to everything that makes it valid for a
  // request: the scope except generatedAt, and the exact buyer identity bundle
  // with its presentation (the scope's bundle hash leaves the presentation
  // out). Another buyer, bundle, Listing pin or term for the job is refused
  // and never joins. A concurrent or repeated request joins the running Vet.
  // A retry uses the job's durable checkpoints and reads back an already
  // anchored record. Unknown signature outcomes require reconciliation; it
  // never repeats a signer or creates another record for the party. A run that
  // fails before any write drops its binding, so a fresh attempt can bind.
  // A request for a finished job reads both records back again before it is
  // answered (recheckFinished), so a receipt that stopped qualifying is refused.
  // The run answers {job,buyerVet,sellerVet}, or {refused:'conflict'|'legacy'}.
  async function recheckFinished(job) {
    if(!await vetAnchored(job.buyerVet,job.binding.buyerIdentityBundle))fail('party_vet_unavailable','the buyer Vet no longer has a verified finalized anchor receipt');
    if(orchestrator&&!await vetAnchored(job.sellerVet,listing.seller.identity))fail('party_vet_unavailable','the seller Vet no longer has a verified finalized anchor receipt');
    const sellerVet=orchestrator?job.sellerVet:await produceSeller(job);
    return sellerVet.refused?sellerVet:{job,buyerVet:job.buyerVet,sellerVet};
  }
  // Only in-process producers defer deletion; no owner record survives a crash.
  function trackProducer(job,work){
    running.set(job.jobId,(running.get(job.jobId)??0)+1);
    return Promise.resolve().then(work).finally(()=>{
      const count=running.get(job.jobId);if(count===1)running.delete(job.jobId);else running.set(job.jobId,count-1);
      if(!running.has(job.jobId)&&drops.has(job.jobId))drop(job.jobId).catch(logged('deletion',job.jobId));
    });
  }
  function jobVet(scope,buyerIdentityBundle,open,ticket) {
    const binding=bindingFor(scope,buyerIdentityBundle);
    let job=vets.get(scope.jobId);
    if(job&&job.incarnation!==ticket.incarnation) return Promise.reject(Object.assign(new Error('the producer admission changed'),{code:'context_released'}));
    if(job&&!same(job.binding,binding))return Promise.resolve({refused:'conflict'});
    if(!job){job={jobId:scope.jobId,incarnation:ticket.incarnation,binding:clone(binding),buyerVet:null,sellerVet:null,running:null,finished:false,writeStarted:false,evicted:false,open};vets.set(scope.jobId,job);}
    if(job.finished&&job.running)return job.running.then(()=>trackProducer(job,()=>recheckFinished(job)));
    if(!job.running){
      job.open=open;
      const run=trackProducer(job,async()=>{
        const row=await state.read(job.jobId);
        if(!liveJob(row,job))fail('context_released','the producer admission is no longer live');
        job.writeStarted||=row.writeStarted===true;
        try{
          const session=createInMemoryFencedSessionStore();await session.create({jobId:scope.jobId,phase:'settle-pending',now:now()});const leased=await session.acquireLease({jobId:scope.jobId,owner:'devnet-demo-party-vet',ttlMs:300000,now:now()});if(!leased.ok)throw new Error(`party Vet lease failed: ${leased.reason}`);
          guard(job,'party Vet');
          if(!orchestrator&&!counterpartyReady()&&!(await state.read(job.jobId))?.counterpartyRecord)
            fail('counterparty_vet_required','a buyer verifier and its challenge ledger are required');
          // The orchestrator signs its own record first: a seller non-pass then costs one write, not two.
          if(orchestrator){
            if(job.sellerVet&&!await vetAnchored(job.sellerVet,listing.seller.identity))fail('party_vet_unavailable','the seller Vet kept from an earlier attempt no longer has a verified finalized anchor receipt');
            job.sellerVet??={...await produce({job,identityBundle:clone(listing.seller.identity),session,lease:leased.lease,role:'seller'}),identityBundle:clone(listing.seller.identity)};
            if(job.sellerVet.refused)return job.sellerVet;
          }
          if(job.buyerVet&&!await vetAnchored(job.buyerVet,buyerIdentityBundle))fail('party_vet_unavailable','the buyer Vet kept from an earlier attempt no longer has a verified finalized anchor receipt');
          job.buyerVet??=await produce({job,identityBundle:buyerIdentityBundle,session,lease:leased.lease,role:'buyer'});
          if(job.buyerVet.refused)return job.buyerVet;
          const sellerVet=orchestrator?job.sellerVet:await produceSeller(job);
          if(sellerVet.refused)return sellerVet;
          return{job,buyerVet:job.buyerVet,sellerVet};
        }catch(error){
          // Nothing was signed or written under this binding: drop it before
          // any waiter sees the failure.
          if(!job.writeStarted)await unbind(job).catch(()=>{});
          throw error;
        }
      });
      job.running=run;
      // Registered before any waiter, so a waiter that retries finds this
      // run settled and its entry already updated. A finished run is kept
      // for later requests of the job. An ended job's row waits for its run.
      run.then((out)=>{job.finished=Boolean(out.buyerVet);if(!job.finished){job.running=null;forget(job);}else if(job.evicted)forget(job);},()=>{
        job.running=null;
        if(!job.writeStarted||job.evicted)forget(job);
      });
    }
    return job.running;
  }
  // Admission tickets fence production; membership records only answered times.
  // The orchestrator mode is part of its binding only, so counterparty bindings stay byte-identical.
  const bindingFor=(scope,buyerIdentityBundle)=>{return{scope:without(scope,'generatedAt'),buyerIdentityBundle,sellerRequirement:joined?.BASE_REQUIREMENT??SELLER_REQUIREMENT,...(joined?{directed:true}:{}),...(orchestrator?{vetMode}:{})};};
  const validate=(scope)=>{requireJobId(scope?.jobId);if(!Number.isSafeInteger(scope.generatedAt)||scope.generatedAt<0)fail('context_time_invalid','context time must be a nonnegative safe integer');};
  const admissible=(row,ticket)=>Boolean(row?.binding&&same(row.binding,ticket.binding)
    &&row.lifecycle?.incarnation===ticket.incarnation&&row.lifecycle.epoch===ticket.epoch
    &&row.lifecycle.state!=='ended'
    &&(row.lifecycle.state==='open'||row.lifecycle.selected===ticket.time));
  const eligible=(row,ticket)=>admissible(row,ticket)&&row.lifecycle.times.includes(ticket.time);
  const ticketFor=(row,time)=>({binding:clone(row.binding),incarnation:row.lifecycle.incarnation,epoch:row.lifecycle.epoch,time});
  const authorized=(row,ticket,answered=true)=>{if(!(answered?eligible(row,ticket):admissible(row,ticket)))fail('context_released','the context request is no longer authorized');};
  async function admit(scope,buyerIdentityBundle){
    validate(scope);assertAccess(buyerIdentityBundle.presentedBy);
    if(!ownTerms(scope))return{refused:'conflict'};
    const job={jobId:scope.jobId,binding:bindingFor(scope,buyerIdentityBundle),writeStarted:false};
    const live=vets.get(scope.jobId);if(live&&!same(live.binding,job.binding))return{refused:'conflict'};
    const addresses=[buyerIdentityBundle.presentedBy,wallet.claim].map(party=>compositeVerificationAddress(job.jobId,party));
    const bound=await bind(job,addresses);if(bound!=='bound')return{refused:bound};
    const row=await state.update(job.jobId,current=>{
      if(!current?.binding||!same(current.binding,job.binding))fail('binding-changed','context binding changed before admission');
      if(!current.lifecycle&&current.seller)fail('context_lifecycle_uncertain','the retained context has no provable lifecycle membership');
      const fresh=!current.lifecycle;
      current.lifecycle??={incarnation:randomUUID(),epoch:0,state:'open',times:[]};
      const life=current.lifecycle;
      if(life.state==='ended'||(life.state==='selected'&&life.selected!==scope.generatedAt))fail('context_released','the context request was released');
      if(!life.times.includes(scope.generatedAt)&&life.times.length>=CONTEXT_TIMES)fail('context_capacity','no further context request times can be admitted');
      return fresh?current:undefined;
    });
    return{ticket:ticketFor(row,scope.generatedAt)};
  }
  const descriptor=(input,vetRequirements)=>({input:without(input,'generatedAt'),vetRequirements});
  const checkpointRecord=(row,role)=>{
    const kept=Object.values(row.ops?.[role]?.checkpoints??{}).filter(value=>['composite-submitting','complete'].includes(value.stage)&&value.record);
    return kept.length===1?kept[0].record:null;
  };
  // The orchestrator's seller record comes from its own checkpoint and the Listing's bundle. Its buyer record
  // may be absent: a seller non-pass is answered from the one-record state.
  const proofIdentity=(row)=>{
    if(orchestrator){const seller=checkpointRecord(row,'seller');return seller?{buyer:checkpointRecord(row,'buyer'),seller,sellerBundle:listing.seller.identity}:null;}
    const buyer=joined?row.directedRecord:checkpointRecord(row,'buyer');
    if(!buyer||!row.counterpartyRecord||!row.presentation?.bundle?.presentation)return null;
    return{buyer,seller:row.counterpartyRecord,sellerBundle:row.presentation.bundle};
  };
  // All adapters authenticate these exact checkpoint identities at canonical addresses.
  async function project(row,time,produced){
    if(!ownTerms(row.binding?.scope)||sellerFulfilmentVetModeOf(row.binding?.vetMode)!==vetMode)return null;
    const expected=proofIdentity(row);if(!expected)return null;
    const buyerIdentityBundle=row.binding.buyerIdentityBundle,scope={...row.binding.scope,generatedAt:time};
    const records=[],requirements=[],verified={};
    const proof=joined?await directedProof(row,expected,produced):null;
    const sellerRequirement=proof?proof.requirement:SELLER_REQUIREMENT;
    const parties=[['buyer',buyerIdentityBundle,wallet.claim,listing.buyerRequirement],['seller',expected.sellerBundle,orchestrator?wallet.claim:buyerIdentityBundle.presentedBy,sellerRequirement]];
    // The answer lists buyer then seller; the orchestrator reads seller first, as it wrote first.
    for(const [role,bundle,authority,requirement] of orchestrator?[...parties].reverse():parties){
      const logicalAddress=compositeVerificationAddress(row.jobId,bundle.presentedBy);
      const artifact=expected[role];
      let read;
      if(!joined){
        read=await anchor.readRetained({logicalAddress,artifactKind:'CompositeVerificationRecord',fresh:true},PASSIVE_RETAINED_READ);
        if(read?.status!=='present'||!same(read.artifact,artifact))return null;
      }
      const strict=await strictRecord(artifact,{jobId:row.jobId,bundle,requirement,authority,pin:proof?.pin,claims:proof?.[role]});
      if(strict.status!=='valid'||!sameCanonicalClaimIdentity(artifact.signature?.signer,authority)
        ||(!joined&&!await validReceipt(read,logicalAddress,artifact,authority)))return null;
      if(artifact.overallDecision!=='pass')return{refused:nonPass(artifact)};
      if(proof)verified[role]=strict;
      const recordRef={anchor:{kind:'storage-program',locator:logicalAddress},contentHash:contentHash(artifact),signer:authority};
      const index=role==='buyer'?0:1;
      records[index]={identityBundle:clone(bundle),vetRecordRef:recordRef};
      requirements[index]={vetRecordRef:clone(recordRef),evaluatedParty:bundle.presentedBy,requirement:clone(requirement),verifier:authority,freshness:[],dealSpecific:[]};
    }
    const input={jobId:row.jobId,verifiedListing:{disposition:'verified',listing,pin:listingPin(listing)},buyer:records[0],seller:records[1],selectedRail:{...DEM_RAIL},payoutBindings:[{railId:DEM_RAIL.railId,phaseIndex:protocolSupport(listing).phases.payment,payeeAddress:scope.payee}],generatedAt:time};
    const value=descriptor(input,requirements);
    if(row.seller&&(!same(row.seller.input,value.input)||!same(row.seller.vetRequirements,value.vetRequirements)))return null;
    return{scope,input,vetRequirements:requirements,proofs:expected,...(proof?{proof,verified}:{})};
  }
  function checkCandidate(row,ticket,candidate,answered=true){
    authorized(row,ticket,answered);
    if(!same(proofIdentity(row),candidate.proofs))fail('binding-changed','the exact context proofs changed');
    if(row.seller&&(!same(row.seller.input,descriptor(candidate.input,candidate.vetRequirements).input)||!same(row.seller.vetRequirements,candidate.vetRequirements)))fail('conflict','the pinned context changed');
  }
  // The final store operation is the acceptance point; no external awaits follow.
  async function finish(jobId,ticket,candidate,write=false){
    if(releasing.has(jobId))fail('context_released','the context is being released');
    if(write)await state.update(jobId,row=>{
      checkCandidate(row,ticket,candidate,false);let changed=false;
      if(!row.lifecycle.times.includes(ticket.time)){
        if(row.lifecycle.times.length>=CONTEXT_TIMES)fail('context_capacity','no further context answers can be retained');
        row.lifecycle.times.push(ticket.time);changed=true;
      }
      if(!row.seller){row.seller=clone(descriptor(candidate.input,candidate.vetRequirements));changed=true;}
      return changed?row:undefined;
    });
    checkCandidate(await state.read(jobId),ticket,candidate);
    if(releasing.has(jobId))fail('context_released','the context is being released');
    const key=canonicalize(candidate.scope);contexts.set(key,clone({scope:candidate.scope,input:candidate.input,vetRequirements:candidate.vetRequirements}));
    while(contexts.size>CONTEXT_TIMES)contexts.delete(contexts.keys().next().value);
    return candidate;
  }
  const buyerAnswer=value=>({disposition:'present',value:{scope:clone(value.scope),input:clone(value.input)}});
  // writable must re-read the caller's durable purchase state before effects.
  async function resolveBuyer({scope,buyerIdentityBundle},{writable,signal}={}){
    assertKitOperationAdmitted('agreementContextProvider.resolveBuyer');
    requested=true;validate(scope);
    const deadline=joined?monotonicNow()+COUNTERPARTY_WAIT_MS:null;
    if(typeof writable!=='function')throw new TypeError('a durable purchase-state check is required');
    if(writable()!==true)fail('not-pending','the purchase is no longer pending');
    assertAccess(buyerIdentityBundle.presentedBy);
    // A row that already holds the counterparty record needs no verifier, as in jobVet.
    if(!orchestrator&&!counterpartyReady()&&!(await state.read(scope.jobId))?.counterpartyRecord)return{disposition:'rejected',code:'counterparty_vet_required',reason:'a buyer verifier and its challenge ledger are required'};
    for(const [key,row] of await store.entries())if(key.startsWith('seller-challenge/')&&!(await state.read(row.jobId)))await store.update(key,current=>current?.jobId===row.jobId?null:undefined);
    const admitted=await admit(scope,buyerIdentityBundle);
    if(admitted.refused)return{...ADMISSION_REFUSALS[admitted.refused]};
    const job={jobId:scope.jobId,...admitted.ticket,open:()=>!signal?.aborted&&writable()===true};
    const produced=joined?await trackProducer(job,()=>produceDirected(job,signal,deadline)):await jobVet(scope,buyerIdentityBundle,writable,admitted.ticket);
    if(produced.disposition==='indeterminate')return produced;
    if(produced.refused)return typeof produced.refused==='object'?produced.refused:{disposition:'rejected',reason:'context binding conflict'};
    const row=await state.read(scope.jobId);authorized(row,admitted.ticket,false);
    const candidate=await project(row,scope.generatedAt,produced);if(joined)guard(job,'context');if(candidate?.refused)return candidate.refused;if(!candidate)fail('party_vet_unavailable','the exact context proofs do not authenticate');
    return buyerAnswer(await finish(scope.jobId,admitted.ticket,candidate,true));
  }
  async function readCandidate(scope,buyerIdentityBundle){
    validate(scope);assertAccess(buyerIdentityBundle.presentedBy);
    const row=await state.read(scope.jobId);
    if(!row?.binding||!row.lifecycle||!same(row.binding,bindingFor(scope,buyerIdentityBundle)))return null;
    const ticket=ticketFor(row,scope.generatedAt);
    // An orchestrator non-pass never retains an answer time, so only the admitted request is checked for it.
    if(!(orchestrator?admissible(row,ticket):eligible(row,ticket)))return null;
    const candidate=await project(row,scope.generatedAt);
    if(candidate?.refused)return orchestrator&&!admissible(await state.read(scope.jobId),ticket)?null:candidate;
    if(!candidate||!eligible(row,ticket))return null;
    try{return await finish(scope.jobId,ticket,candidate);}catch(error){if(!['context_released','binding-changed','conflict'].includes(error?.code))throw error;return null;}
  }
  async function recoverBuyer({scope,buyerIdentityBundle}){
    assertKitOperationAdmitted('agreementContextProvider.recoverBuyer');
    requested=true;
    const candidate=await readCandidate(scope,buyerIdentityBundle);return candidate?.refused??(candidate?buyerAnswer(candidate):null);
  }
  // Readback only, for a plan step that ended before its Vet record writes read back as included: each of the
  // job's two Vet records with a retained intent is read back, never sent again. Nothing is signed or intended;
  // the anchor saves a record it authenticates as included, so the next plan request completes from it.
  // Answers present only when both of the job's records have a retained write and each reads back as included,
  // absent when neither is retained, else indeterminate (a record never written, or one with no readback answer).
  async function readBackRecords({jobId,buyer}){
    requireJobId(jobId);assertAccess(buyer);
    const reads=[];
    for(const party of [buyer,wallet.claim]){
      const logicalAddress=compositeVerificationAddress(jobId,party);
      reads.push(await anchor.hasIntent(logicalAddress)?await anchor.readRetained({logicalAddress,artifactKind:'CompositeVerificationRecord',fresh:true},PASSIVE_RETAINED_READ):null);
    }
    if(reads.every(read=>read===null))return{disposition:'absent',reason:'no Vet record write is retained for this job'};
    if(reads.every(read=>read?.status==='present'))return{disposition:'present',reason:'both Vet records read back as included'};
    const held=reads.find(read=>read&&read.status!=='present');
    return{disposition:'indeterminate',reason:(held?`a retained Vet record does not read back yet (${held.status}: ${held.reason ?? 'no reason'})`:'a Vet record is not written yet, or a retained one gave no readback answer').slice(0,240)};
  }
  async function resolveSeller({jobId,listingPin:pin,buyerIdentityBundle,generatedAt}){
    assertKitOperationAdmitted('agreementContextProvider.resolveSeller');
    requested=true;validate({jobId,generatedAt});assertAccess(buyerIdentityBundle.presentedBy);
    const row=await state.read(jobId);
    if(!row?.binding||!row.lifecycle)return{disposition:'indeterminate',reason:'buyer context is not retained'};
    const ticket=ticketFor(row,generatedAt);
    if(!eligible(row,ticket))return{disposition:'rejected',reason:'the context request was released'};
    if(!same(row.binding.buyerIdentityBundle,buyerIdentityBundle)||!same(row.binding.scope.listingPin,pin))return{disposition:'rejected',reason:'seller context differs from buyer context'};
    // A completed route can only identify an already admitted candidate.
    if(!row.seller&&readRetainedScope){
      const scope=await readRetainedScope({jobId,buyer:buyerIdentityBundle.presentedBy});
      if(!scope||!same(bindingFor(scope,buyerIdentityBundle),row.binding)||scope.generatedAt!==generatedAt)return{disposition:'indeterminate',reason:'completed route differs'};
    }
    let candidate;
    // An unavailable readback names its cause class (timeout, damaged journal, ...) and never answers a context.
    try{candidate=await project(row,generatedAt);}catch(error){if(!orchestrator)throw error;return{disposition:'indeterminate',reason:`party Vet readback failed (${readbackCause(error)})`};}
    if(!candidate||candidate.refused)return{disposition:'indeterminate',reason:'party Vet receipts no longer authenticate'};
    try{await finish(jobId,ticket,candidate);}catch(error){if(!['context_released','binding-changed','conflict'].includes(error?.code))throw error;return{disposition:'indeterminate',reason:'the context lifecycle changed'};}
    return{disposition:'present',value:{input:clone(candidate.input),vetRequirements:clone(candidate.vetRequirements)}};
  }
  // The row names this request's job and is still open: bound, not yet admitted (a cut between
  // those two writes), or admitted and not ended. A missing row says nothing: nothing marks an
  // ended job whose row was deleted.
  const resumableRow=(row,scope,buyerIdentityBundle)=>Boolean(row?.binding&&same(row.binding,bindingFor(scope,buyerIdentityBundle))
    &&(!row.lifecycle||admissible(row,ticketFor(row,scope.generatedAt))));
  const hasOperations=ops=>Object.values(ops??{}).some(entries=>Object.keys(entries??{}).length>0);
  // Whether the row shows any signing started for the party: a retained presentation or Vet
  // record of the seller, or a checkpoint, step or signature of the SDK steps.
  const signingStarted=(row,party)=>party===wallet.claim
    ?Boolean(row.presentation||row.counterpartyRecord)||hasOperations(row.ops?.seller)
    :hasOperations(row.ops?.buyer);
  // What a clean cut must find unchanged when the row is read again after the anchor reads.
  const cutState=row=>[row.presentation??null,row.counterpartyRecord??null,row.ops??null,row.lifecycle?.incarnation??null,row.lifecycle?.epoch??null];
  // Count missing, released and provably unsent writes. All other records must be verified.
  // The orchestrator's resume, seller then buyer, each read with the anchor's no-intent proof. An address is done
  // when the retained record passes for this exact bundle and requirement with a finalized receipt.
  // Anything else answers null. Whether a retained signature is reused is decided later, by the resumed step.
  // For a kept start, whose CREATE may have left, two more proofs answer {writes:0,kept}: 'landed' when every address is done, so that
  // resolveBuyer only finishes, and 'refused' when the chain proves that a retained CREATE can never land; nothing is written in its place.
  async function resumableOrchestrator({scope,buyerIdentityBundle},row,keptStart){
    let writes=0;
    for(const bundle of [listing.seller.identity,buyerIdentityBundle]){
      const logicalAddress=compositeVerificationAddress(scope.jobId,bundle.presentedBy);
      const read=await anchor.readRetained({logicalAddress,artifactKind:'CompositeVerificationRecord',fresh:true,proofOfNoIntent:true},PASSIVE_RETAINED_READ);
      if(isDeadRefusedCreate(read))return keptStart?{writes:0,kept:'refused'}:null;
      if(isProvenUnsignedAbsence(read)||canContinueCreate(read)){writes++;continue;}
      const expected=checkpointRecord(row,bundle.presentedBy===wallet.claim?'seller':'buyer');
      if(read?.status!=='present'||!expected||!same(read.artifact,expected)||read.artifact.overallDecision!=='pass'
        ||(await strictRecord(read.artifact,{jobId:scope.jobId,bundle,requirement:requirementOf(bundle),authority:wallet.claim})).status!=='valid'
        ||!await validReceipt(read,logicalAddress,read.artifact,wallet.claim,{fresh:true}))return null;
    }
    const current=await state.read(scope.jobId);
    if(!resumableRow(current,scope,buyerIdentityBundle)||!same(cutState(current),cutState(row)))return null;
    return writes?{writes}:keptStart?{writes,kept:'landed'}:null;
  }
  async function resumableBuyer({scope,buyerIdentityBundle},{keptStart=false,writable}={}){
    requested=true;
    if(!ownTerms(scope))return null;
    validate(scope);assertAccess(buyerIdentityBundle.presentedBy);
    const row=await state.read(scope.jobId);if(!resumableRow(row,scope,buyerIdentityBundle))return null;
    if(orchestrator)return resumableOrchestrator({scope,buyerIdentityBundle},row,keptStart===true);
    if(joined)return resumableTwoSided({directedVet:joined.directedVet,seller:wallet.claim,jobId:scope.jobId,open:writable});
    let writes=0,cut=false;
    for(const party of [buyerIdentityBundle.presentedBy,wallet.claim]){
      const logicalAddress=compositeVerificationAddress(scope.jobId,party);
      if(!(await anchor.hasIntent(logicalAddress))){if(signingStarted(row,party))return null;writes++;cut=true;continue;}
      const read=await anchor.readRetained({logicalAddress,artifactKind:'CompositeVerificationRecord',fresh:true},PASSIVE_RETAINED_READ);
      if(isProvenUnsignedAbsence(read)||canContinueCreate(read)||isDeadRefusedCreate(read)){writes++;cut=true;continue;}
      if(read?.status!=='present')return null;
      const seller=party===wallet.claim,bundle=seller?row.presentation?.bundle:buyerIdentityBundle;
      const expected=seller?row.counterpartyRecord:Object.values(row.ops?.buyer?.checkpoints??{}).find(value=>value.record)?.record;
      const authority=seller?buyerIdentityBundle.presentedBy:wallet.claim,requirement=seller?SELLER_REQUIREMENT:listing.buyerRequirement;
      if(!bundle||!expected||!same(read.artifact,expected)||read.artifact.overallDecision!=='pass'
        ||(await strictRecord(read.artifact,{jobId:scope.jobId,bundle,requirement,authority})).status!=='valid'
        ||!await validReceipt(read,logicalAddress,read.artifact,authority))return null;
    }
    const current=await state.read(scope.jobId);
    return cut&&resumableRow(current,scope,buyerIdentityBundle)&&same(cutState(current),cutState(row))?{writes}:null;
  }
  // Whether the job holds a seller or buyer Vet CREATE withheld before any possible transmission. Passive: no lock, no write.
  async function withheldVet({jobId}){
    requireJobId(jobId);
    return (await anchor.withheldCreates({jobId})).some(candidate=>candidate.artifactKind==='CompositeVerificationRecord');
  }
  // The explicit resume of a withheld Vet CREATE, on the orchestrator's recovering context attempt for this exact request. It
  // answers null (the proof unused) for the counterparty mode, a row that is not admissible or a job with no withheld Vet. Before
  // `admitResume` uses the proof it requires the route's `expectedAgreementHash` to be this scope's hash and the row to bind this
  // request (explicit_resume_mismatch), then the job's effect authority and its Vet pass. It then sends the retained CREATE once
  // (runExplicitResume, anchor.resumeRetained) and waits for its inclusion; refusals reject as the resume answers. Like the job's
  // own Vet producer, the resume holds only the admission it started under: a release or sweep of the job that is running as it
  // starts, or begins before it ends, makes each later check refuse, the reopen's last check before its broadcast included.
  async function resumeWithheldVet({scope,buyerIdentityBundle},{writable,admitResume,expectedAgreementHash}={}){
    assertKitOperationAdmitted('agreementContextProvider.resumeWithheldVet');
    if(!orchestrator)return null;
    validate(scope);assertAccess(buyerIdentityBundle.presentedBy);
    if(typeof writable!=='function'||typeof admitResume!=='function')throw new TypeError('a Vet resume needs the attempt\'s writable check and the request\'s resume');
    const ending=releasing.has(scope.jobId)||drops.has(scope.jobId);
    const job={jobId:scope.jobId,generatedAt:scope.generatedAt,binding:bindingFor(scope,buyerIdentityBundle),open:ending?()=>false:writable};
    const live=resumes.get(job.jobId)??new Set();resumes.set(job.jobId,live.add(job));
    try{
      const row=await state.read(scope.jobId);
      if(!row?.binding||!row.lifecycle||!admissible(row,ticketFor(row,scope.generatedAt)))return null;
      const [candidate]=(await anchor.withheldCreates({jobId:scope.jobId})).filter(withheld=>withheld.artifactKind==='CompositeVerificationRecord');
      if(!candidate)return null;
      job.incarnation=row.lifecycle.incarnation;
      const {currentAuthorization}=vetCreatePass(job);
      const check=()=>{
        if(expectedAgreementHash!==sellerContextScopeHash(scope)||!same(row.binding,job.binding))fail('explicit_resume_mismatch','the resume names another context scope than the admitted one; nothing was sent');
        return authorizeEffect(job);
      };
      return await runExplicitResume({check,currentAuthorization,admit:admitResume,resume:(action)=>anchor.resumeRetained({logicalAddress:candidate.logicalAddress,
        artifactKind:'CompositeVerificationRecord',explicit:action,expectedAgreementHash,currentAuthorization,awaitInclusion:true,authorize:()=>authorizeEffect(job)})});
    }finally{live.delete(job);if(live.size===0&&resumes.get(job.jobId)===live)resumes.delete(job.jobId);}
  }
  const logged=(operation,jobId)=>()=>log(`party-vet-store: ${JSON.stringify(sellerDiagnostic('party_vet_store_failed',{jobId,operation}))}\n`);
  function evict(jobId,generatedAt){
    const job=vets.get(jobId);if(job){if(generatedAt===null)job.open=()=>false;job.evicted=true;if(!job.running||job.finished)forget(job);}
    // A Vet resume is revoked when its job ends or another of the job's requests is selected.
    for(const resume of resumes.get(jobId)??[])if(generatedAt!==resume.generatedAt)resume.open=()=>false;
    for(const [key,entry] of contexts)if(entry.input.jobId===jobId&&entry.input.generatedAt!==generatedAt)contexts.delete(key);
  }
  // A signature can be lost with no anchor intent to show for it: the signer
  // was asked for bytes that were stored ahead, and the job ended before the
  // intent. Deleting such a row would let a later request bind afresh and
  // sign the same job again.
  async function signatureMayBeLost(row) {
    const asked=['buyer','seller'].some(role=>Object.values(row.ops?.[role]?.signing??{}).some(entry=>entry.signedBytes!==undefined));
    if(!asked||!row.binding)return false;
    const addresses=[row.binding.buyerIdentityBundle.presentedBy,wallet.claim].map(party=>compositeVerificationAddress(row.jobId,party));
    return !(await Promise.all(addresses.map(logicalAddress=>anchor.hasIntent(logicalAddress)))).some(Boolean);
  }
  // Answers whether the row was physically deleted. A row that may hold a lost
  // signature is reduced to an ended marker instead and kept for good.
  async function drop(jobId){
    requireJobId(jobId);evict(jobId,null);drops.add(jobId);
    let removed=false,marked=false;
    const ended=await state.update(jobId,row=>{
      if(!row)return undefined;
      if(row.lifecycle?.state!=='ended'){row.lifecycle={...(row.lifecycle??{incarnation:randomUUID(),epoch:0,times:[]}),epoch:(row.lifecycle?.epoch??0)+1,state:'ended',times:[]};return row;}
      return undefined;
    });
    if(!ended){drops.delete(jobId);return true;}
    const lost=!ended.endedMarker&&!running.has(jobId)&&await signatureMayBeLost(ended);
    await state.update(jobId,row=>{
      if(!row){removed=true;return undefined;}
      if(row.lifecycle?.state!=='ended'||row.lifecycle.incarnation!==ended?.lifecycle?.incarnation||row.lifecycle.epoch!==ended?.lifecycle?.epoch)return undefined;
      // Other providers are fenced by ended/missing rows at authorizeEffect.
      // Only this provider's running producer defers physical deletion.
      if(running.has(jobId))return undefined;
      if(row.endedMarker){marked=true;return undefined;}
      if(lost){marked=true;return{lifecycle:row.lifecycle,endedMarker:true};}
      removed=true;return null;
    });
    if(removed||marked){for(const [key,row] of await store.entries())if(key.startsWith('seller-challenge/')&&row.jobId===jobId)await store.update(key,current=>current?.jobId===jobId?null:undefined);drops.delete(jobId);}
    return removed;
  }
  function release({jobId,generatedAt=null}){
    requireJobId(jobId);if(generatedAt!==null)validate({jobId,generatedAt});
    evict(jobId,generatedAt);releasing.set(jobId,(releasing.get(jobId)??0)+1);
    const completion=generatedAt===null?drop(jobId).then(deleted=>({invalidated:true,deleted})):state.update(jobId,row=>{
      if(!row?.lifecycle||!row.lifecycle.times.includes(generatedAt)||row.lifecycle.state==='ended')fail('context_released','selection requires an admitted open request');
      const life=row.lifecycle;
      if(life.state==='selected'){if(life.selected!==generatedAt)fail('context_released','the job already selected another request');return undefined;}
      row.lifecycle={...life,epoch:life.epoch+1,state:'selected',selected:generatedAt,times:[generatedAt]};return row;
    }).then(row=>({selected:generatedAt,epoch:row.lifecycle.epoch}));
    // Optional callback callers may ignore completion; awaiting callers see failures.
    const settled=()=>{const count=releasing.get(jobId);if(count===1)releasing.delete(jobId);else releasing.set(jobId,count-1);};
    void completion.then(settled,error=>{settled();logged('release',jobId)(error);});return completion;
  }
  async function sweep(ended){let deleted=0;for(const jobId of await state.jobs())if(ended(jobId)===true&&await drop(jobId))deleted++;return{deleted,usage:store.usage?.()??null};}
  // Sets the reader resolveSeller consults for a completed route: once, before the first context resolution call (resolveBuyer,
  // recoverBuyer, resolveSeller or resumableBuyer; readBackRecords does not count), and only when none was given at construction.
  // Returns the seller presenter this provider was built for. Any other call throws a TypeError and changes nothing.
  function bindRetainedScope(reader){
    if(typeof reader!=='function')throw new TypeError('the retained scope reader must be a function');
    if(readRetainedScope)throw new TypeError('the retained scope reader is already set');
    if(requested)throw new TypeError('the retained scope reader cannot be set after the first context resolution call');
    readRetainedScope=reader;
    return Object.freeze({sellerBundlePresentedBy:sellerPresentedBy});
  }
  // Replay only a context that was already admitted. No evaluator, signature,
  // CREATE or context write can be requested by this read.
  async function readPair({ input, vetRequirements }, signal) {
    assertKitOperationAdmitted('agreementContextProvider.resolveSeller');
    if (!joined || !joined.readRegistry) throw unsettled();
    const { jobId, generatedAt } = input;
    const row = await state.read(jobId);
    if (!row?.seller || row.binding?.directed !== true || row.jobId !== jobId) throw unsettled();
    const ticket = ticketFor(row, generatedAt);
    if (!eligible(row, ticket)) throw unsettled();
    const candidate = await project(row, generatedAt);
    if (!candidate?.proof || !same(candidate.input, input) || !same(candidate.vetRequirements, vetRequirements)) throw unsettled();
    const { proof, verified } = candidate;
    signal.throwIfAborted();
    const registry = await joined.readRegistry(jobId);
    if (registry?.jobId !== jobId || registry.snapshotHash !== proof.pin) throw unsettled();
    const session = { job: jobId, parties: { buyer: input.buyer.identityBundle.presentedBy, seller: wallet.claim } };
    const requirements = { sellerAboutBuyer: listing.buyerRequirement, buyerAboutSeller: proof.requirement };
    const { evaluations } = joined.expectedEvaluations(session, requirements);
    const side = (role, presented) => ({ state: 'fetched', presented,
      copies: [{ verification: verified[role], signed: null, receipt: proof.receipts[role] }] });
    const bundle = row.binding.buyerIdentityBundle;
    const sides = {
      sellerAboutBuyer: side('buyer', { for: evaluations.sellerAboutBuyer, challenge: bundle.sessionNonce, bundle }),
      buyerAboutSeller: side('seller', proof.presented),
    };
    signal.throwIfAborted();
    await finish(jobId, ticket, candidate);
    return { requirements, sides };
  }
  const provider = {vetMode,resolveBuyer,recoverBuyer,readBackRecords,resumableBuyer,resolveSeller,release,sweep,bindRetainedScope,bindCounterparty,withheldVet,resumeWithheldVet,usage:()=>store.usage?.()??null,assertBuyerAccess:assertAccess,contexts,invocations};
  if (!orchestrator) pairReaders.set(provider, { readPair, ready: () => Boolean(joined) });
  return provider;

}

// The writer causes a purchase's attempt note may name: a fixed code and its
// public text. Lower-layer text stays in internal causes, never in public logs.
const WRITER_CAUSES=Object.freeze({
  conflict:'another record is already retained for this address',
  'binding-changed':'the job\'s Vet binding changed under this run; nothing was written',
  denied:'the seller approval was refused',
  rejected:'the anchor rejected the write',
  indeterminate:'the write outcome is not known yet',
  invalid:'the record failed the anchor checks',
  closed:'buyer access is closed',
  'not-pending':'the purchase is no longer pending; no new write was started',
  capacity:'a seller journal is full; this write was not stored',
  busy:'a seller journal is busy or its lock is held; this write was not started',
  failed:'the write failed',
});
const THROWN_CAUSES=Object.freeze({conflict:'conflict','binding-changed':'binding-changed',indeterminate:'indeterminate',invalid:'invalid',buyer_access_closed:'closed','not-pending':'not-pending','not-authorized':'not-pending','journal-capacity':'capacity',seller_wallet_journal_full:'capacity','journal-busy':'busy'});
const writerCode=(error,out)=>out
  ? out.status==='rejected'?(/^user_rejected:/.test(out.reason ?? '')?'denied':'rejected'):out.status==='indeterminate'?'indeterminate':'failed'
  : Object.hasOwn(THROWN_CAUSES,error?.code ?? '')?THROWN_CAUSES[error.code]:'failed';
// The cause a failed orchestrator readback may name: one of a closed set, never
// the thrown value's own text. It cannot throw, so the catch that calls it stays total.
const READBACK_CAUSES=new Set(['journal-integrity','journal-busy','journal-capacity','indeterminate']);
const readbackCause=error=>{try{return error?.name==='TimeoutError'?'timeout':READBACK_CAUSES.has(error?.code)?error.code:'unavailable';}catch{return 'unavailable';}};

const LEGACY_REASON=`${LEGACY_PARTY_VET_STATE}: this purchase was started by an earlier server version; nothing was signed or sent; start a new purchase`;
// The definite answer to a request that cannot be admitted, by the refusal `admit` gives.
const ADMISSION_REFUSALS=Object.freeze({
  legacy:Object.freeze({disposition:'rejected',code:LEGACY_PARTY_VET_STATE,reason:LEGACY_REASON}),
  mode:Object.freeze({disposition:'rejected',code:'vet_mode_mismatch',reason:'the retained party Vet binding uses another Vet mode'}),
  conflict:Object.freeze({disposition:'rejected',code:'context_conflict',reason:'context binding conflict'}),
});

const CONTEXT_TIMES=16;
const INVOCATION_DIAGNOSTIC_LIMIT=CONTEXT_TIMES*2;
