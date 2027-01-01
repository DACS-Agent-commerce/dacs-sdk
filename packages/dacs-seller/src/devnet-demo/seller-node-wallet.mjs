// The seller's Node wallet, built through the client's Node composition (`@kynesyslabs/dacs-client/node-wallet`), held while purchase actions are held.
// The kit has no wallet of its own: the composition signs and sends through the client's effect gate, under the kit's
// operation guard and the client's purchase hold. This module adds the seller state directory's ownership proof, the
// recovery of lock rows a dead holder left in the client journals it opens, the custody claim check, the approval
// accounting of every wallet request, each request's own signing check, and the composition's payment-evidence adapter,
// with the kit operation guard checked at each of its effect calls.
import { AsyncLocalStorage } from 'node:async_hooks';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { createEffectHistoryReader } from '@kynesyslabs/dacs-client/wallet/effect-history';
import { expiredCommitment } from './wallet-lane-hold.mjs';
import { guardCommitmentPasses } from './commitment-window.mjs';
import { createNodeSellerComposition, releaseAbandonedJournalLocks } from '@kynesyslabs/dacs-client/node-wallet';
import { validateMnemonic } from '../cli/node-identity.mjs';
import { claimForAddress } from '../dacs/demos-claims.mjs';
import { assertKitOperationAdmitted } from '../kit-operation-guard.mjs';
import { OperationError } from '../operations.mjs';
import { sellerDiagnostic } from '../seller-diagnostics.mjs';
import { parseSellerKeyRecord, runtimeSupported, SellerKeyError } from '../seller-key.mjs';
import { boundedResolutionValue, isResolverDeadline, resolveWithDeadline } from '../util/bounded-resolution.mjs';
import { assertNotStoppedNow, createApprovalHold, endApprovalHold, takeApprovalHold } from './approval-hold.mjs';
import { OPERATOR_CLOSING, SELLER_ISSUANCE_JOURNALS, SELLER_POLICY_WINDOW_MS } from './operator-approval.mjs';
import { runAheadApproval } from './create-operation.mjs';
import { FATE_UNPROVEN, QUALIFIED_LEGACY_ROOM1_COMMIT } from '@kynesyslabs/dacs/substrate';
import { rememberNetwork } from '@kynesyslabs/dacs/wire';
import { assertQualifiedDeployment, readQualificationObservation } from './deployment-qualification.mjs';
import { SELLER_STATE_LOCK_FILE } from './seller-state-lock.mjs';
import { announceWalletAsk, recordWalletAsk } from './wallet-asks.mjs';
import { provenWithheldVet } from './withheld-vet.mjs';
import { createWalletJournalRoom } from './wallet-journal-room.mjs';

const JOURNAL_MODES = ['create', 'open'];
const APPROVAL_MODES = ['policy', 'manual'];
// The balance read: one getAddressInfo answer, bounded before and after decoding, under one deadline.
const BALANCE_READ_LIMITS = Object.freeze({ maxBytes: 64 * 1024, timeoutMs: 10_000 });
const BALANCE_VALUE_LIMITS = Object.freeze({ ...BALANCE_READ_LIMITS, maxValues: 256, maxDepth: 8, maxListEntries: 64 });
const OS_AMOUNT = /^(?:0|[1-9][0-9]*)$/;
const SEND = 'sendTransaction';
// The client gate's two execute stages, which come after the signature (GATED_EXECUTE_STAGES in the client's
// node-wallet-session.mjs, not exported); every other gate phase is a signing phase.
const TRANSMISSION_STAGES = ['confirmTx', 'broadcastTx'];

const withCause = (error, cause) => (cause === undefined ? error : Object.assign(error, { cause }));

// The state lock must be the one for this data directory and still be held by this process.
function assertStateOwnership(dataDirectory, stateLock) {
  let held = false, cause;
  try {
    held = stateLock.path === join(realpathSync(dataDirectory), SELLER_STATE_LOCK_FILE) && stateLock.held() === true;
  } catch (error) { cause = error; }
  if (!held) throw withCause(new OperationError('state_ownership_required', 'the seller state lock for this data directory must be held'), cause);
}

// A mode outside its two values is refused, never read as the other one.
function checkModes({ journalMode, approvalMode, readDeploymentEvidence }) {
  if (!JOURNAL_MODES.includes(journalMode)) throw new TypeError("journalMode must be 'create' or 'open'");
  if (!APPROVAL_MODES.includes(approvalMode)) throw new TypeError("approvalMode must be 'policy' or 'manual'");
  if (typeof readDeploymentEvidence !== 'function') throw new TypeError('readDeploymentEvidence must be a function');
}

// The record's mnemonic as a detached UTF-8 copy, which the client zero-fills.
function mnemonicCopy(keyRecord) {
  return new TextEncoder().encode(parseSellerKeyRecord(keyRecord, validateMnemonic).mnemonic);
}

// Runs every close in `opened`, newest first, and empties it; throws the first failure after trying them all.
async function closeAll(opened) {
  let failure;
  for (const close of opened.splice(0).reverse()) {
    try { await close(); } catch (error) { failure ??= error; }
  }
  if (failure) throw failure;
}

// Opens a client durable journal in the data directory with the client's `openDurableWalletJournal`; a first start creates
// it, every later one opens it, so a lost journal is never made anew.
function openJournal(openDurableWalletJournal, dataDirectory, name, journalMode, opened) {
  const journal = openDurableWalletJournal({ path: join(dataDirectory, name), mode: journalMode });
  opened.push(() => journal.close());
  return journal;
}

// The account balance in OS through the source's read-only RPC: a 64 KiB reply, a 10 s deadline, then value limits.
async function readBalanceOf(transport, address) {
  let reply;
  try {
    reply = boundedResolutionValue(await resolveWithDeadline(limits => transport.readRpc('/', { method: 'nodeCall', params: [{ message: 'getAddressInfo', data: { address } }] }, limits),
      BALANCE_READ_LIMITS), BALANCE_VALUE_LIMITS);
  } catch (cause) {
    throw withCause(new OperationError('seller_balance_unavailable', 'the balance read did not answer', isResolverDeadline(cause) ? 'timeout' : 'read-failed'), cause);
  }
  const balance = reply?.result === 200 ? reply.response?.balance : undefined;
  if (typeof balance !== 'string' || !OS_AMOUNT.test(balance)) throw new OperationError('seller_balance_invalid', 'the balance answer is not one canonical OS amount');
  return { address, balanceOs: balance };
}

// A diagnostics sink sees only the closed projection of an error's code; a failing sink changes nothing.
function reportDiagnostic(diagnostics, error) {
  try { diagnostics?.(sellerDiagnostic(error?.code)); } catch { /* the caller's own outcome is the one to report */ }
}

// The request's own check, when it has one: called with no arguments and never awaited, it must answer exactly true. Any
// other answer, a throw or a promise withdraws the write: the attempt keeps `when`, and the refusal is thrown.
function checkRequest(attempt, when) {
  const authorize = attempt?.authorize;
  if (authorize === undefined) return;
  let allowed, cause;
  try { allowed = authorize(); } catch (error) { cause = error; }
  if (allowed === true) return;
  try { if (typeof allowed?.then === 'function') allowed.then(undefined, () => {}); } catch { /* refused either way */ }
  attempt.withdrawn = when;
  throw withCause(new OperationError('not-authorized', `the write was withdrawn ${when}; nothing was signed`), cause);
}

const refused = (code, message, fields = {}) => ({ success: false, data: null, error: { code, message, ...fields } });
// `detail`, when the approver gave one, says why the approval ended undecided (the ask expired, the seller stopped, the operation closed).
const closingAnswer = (detail) => refused(OPERATOR_CLOSING, 'the operator is closing: the approval was not decided and nothing was signed', detail === undefined ? {} : { detail });
const withdrawnAnswer = attempt => refused('not-authorized', `the write was withdrawn ${attempt.withdrawn}; nothing was signed or sent`);
const CAPTURE = 'capture', HOLD = 'hold';

// The answer for an approval decided before its pass that gave no hold: a shutdown that cut it, the request's own check that
// withdrew it, a policy refusal because another write holds an open sign line on the wallet nonce (contention the caller asks
// again, never an operator denial), any other thrown error with its own code, or a refusal.
function decisionAnswer(attempt, failure) {
  if (attempt.closing) return closingAnswer(failure?.detail);
  if (attempt.withdrawn) return withdrawnAnswer(attempt);
  if (failure?.code === 'approval_refused' && failure.reason === 'sign-authorization-open') return refused('sign-authorization-open', failure.message);
  if (failure !== undefined) return refused(typeof failure?.code === 'string' ? failure.code : 'internal_error', String(failure?.message ?? failure));
  return refused('user_rejected', 'the request was not approved; nothing was signed');
}

// Accounts one wallet request in the approval ledger. `approve` records every request it accepts, then asks the request's own
// check. A broadcast-started record written to a journal (`issuing`) marks the request sent before the write runs, so a failed
// write still counts as sent. When the request ends, each recorded request is settled: released if nothing was sent; spent if
// the transport itself proved inclusion or the node refused the broadcast; otherwise unknown, which keeps the hold. A 200 reply
// alone proves nothing. A shutdown that ended the approval answers the request with OPERATOR_CLOSING, which the caller keeps
// askable. `signingCheck` asks the current request's check again at every gate phase before transmission, and then has the ledger
// save each of the attempt's approved requests as asked of the key, with the account number and the reference block of the transaction
// the gate names, right before the key signs; when that fails, or the ledger has no line to save as asked for a write that needs one,
// nothing is signed. A payment-evidence signature runs in no attempt: its own journal keeps it. Once a line is saved as asked, a
// confirmation request that reaches the gate counts as sent too, since the node then has the signed bytes. A request ends only after its
// key and node calls.
// Before a pass, `capture` runs the request up to its approval ask (the hook records it and answers false, so nothing is
// signed) and `decide` asks `approve` about it, turning acceptance into a hold (approval-hold.mjs); `run` with that hold answers
// the hook once, only for the same bytes while the hold is current. The hold's `release()` settles an attempt it never used.
function createApprovalAttempt(approve, diagnostics, stopped, clock) {
  const scope = new AsyncLocalStorage();
  // The approval that keeps sign lines (composeSellerApproval in policy mode) is the one that reconciles them. It decides every write
  // by such a line but a Listing.
  const needsSignLine = (request) => typeof approve.reconcile === 'function' && request?.content?.artifactKind !== 'Listing';
  // The key was asked for a Vet write that no node was given: whether it signed is not known, so its line stays open.
  const vetKeyAsked = (attempt, request) => attempt.signing && attempt.asked && request.content.artifactKind === 'CompositeVerificationRecord';
  const outcomeOf = (attempt, result, request) => !attempt.sent
    ? (attempt.left || vetKeyAsked(attempt, request) ? 'unknown' : 'released')
    : result?.data?.writeProof?.disposition === 'included' || result?.error?.code === 'broadcast_rejected' ? 'spent' : 'unknown';
  const newAttempt = (authorize, mode = null) => ({ sent: false, asked: false, left: false, closing: false, requests: [], approved: [], keyChecks: [], authorize, withdrawn: null, mode, capture: null, hold: null, holdUsed: false });
  async function settleAttempt(attempt, result) {
    for (const request of attempt.requests.splice(0)) {
      try { await approve.settle(request, outcomeOf(attempt, result, request)); } catch (error) { reportDiagnostic(diagnostics, error); }
      // Hand every transaction given to a node for confirmation to readback, along with unsent Vet writes that reached the key.
      if (attempt.left || (vetKeyAsked(attempt, request) && !attempt.sent)) announceWalletAsk(request);
    }
  }
  // An attempt whose pass sent by a path that never took its hold (a withheld broadcast's reopen), settled from that pass's result.
  const settleSentAttempt = (attempt, result) => { attempt.sent = true; return settleAttempt(attempt, result); };
  async function ask(request) {
    const current = scope.getStore();
    let accepted;
    if (current) announceWalletAsk(request);
    try { accepted = await approve(request); } catch (error) {
      if (error?.code === OPERATOR_CLOSING && current) current.closing = true;
      throw error;
    }
    if (accepted) current?.approved.push(request);
    if (accepted && approve.settle) current?.requests.push(request);
    if (accepted === true && current) {
      const now = () => clock === undefined ? Date.now() : clock.now();
      const steady = performance.now();
      let start, ended = false;
      try { start = now(); } catch { ended = true; }
      current.expired = () => {
        if (ended || current.signing) return ended;
        try {
          const at = now();
          ended = approve.expired?.(request) === true || !Number.isSafeInteger(start) || !Number.isSafeInteger(at) ||
            at < start || at - start >= SELLER_POLICY_WINDOW_MS || performance.now() - steady >= SELLER_POLICY_WINDOW_MS;
        } catch { ended = true; }
        return ended;
      };
    }
    if (accepted === true) checkRequest(current, 'after its approval');
    return accepted;
  }
  // The hook's answer in a pass that holds an approval: the ahead decision already recorded the request, so nothing is asked
  // or appended here.
  function answerFromHold(attempt, request) {
    if (!attempt.holdUsed && JSON.stringify(request) === attempt.hold.requestText && attempt.hold.revision() !== null) {
      attempt.holdUsed = true;
      checkRequest(attempt, 'after its approval');
      return true;
    }
    attempt.withdrawn = 'because it differs from the request approved before its pass, or that approval is no longer current';
    throw new OperationError('not-authorized', 'the request differs from the one approved before its pass, or that approval is no longer current; nothing was signed');
  }
  return {
    approve: async request => {
      const attempt = scope.getStore();
      if (attempt?.mode === CAPTURE) { attempt.capture ??= { request, requestText: JSON.stringify(request) }; return false; }
      if (attempt?.mode === HOLD) return answerFromHold(attempt, request);
      return ask(request);
    },
    signingCheck: ({ phase, nonce, referenceBlock, keyUnused }) => {
      const attempt = scope.getStore();
      if (phase === 'confirmTx' && attempt?.asked) attempt.left = true;
      if (TRANSMISSION_STAGES.includes(phase)) return;
      checkRequest(attempt, 'before it was signed');
      for (const request of attempt?.approved ?? []) {
        if (recordWalletAsk(request, { nonce, referenceBlock })) attempt.asked = true;
        else if (needsSignLine(request)) {
          attempt.withdrawn = 'because the approval ledger has no line that says its key is asked';
          throw new OperationError('not-authorized', `the write was withdrawn ${attempt.withdrawn}; nothing was signed`);
        }
      }
      // A synced wallet-asked line can take time. Check again at the key, then leave signed work to readback.
      if (attempt?.expired?.()) {
        attempt.withdrawn = 'because its approval expired';
        throw new OperationError('approval_ask_expired', 'the approval expired before signing');
      }
      if (attempt && phase === 'sign') { attempt.signing = true; attempt.keyChecks.push(keyUnused); }
    },
    issuing(value) {
      if (value?.stage === 'broadcast-started') { const attempt = scope.getStore(); if (attempt) attempt.sent = true; }
    },
    run(work, authorize, hold) {
      let attempt = newAttempt(authorize);
      if (hold !== undefined) {
        attempt = takeApprovalHold(hold);
        if (attempt === null) return Promise.resolve(refused('not-authorized', 'the approval held for this request is gone; nothing was signed or sent'));
        Object.assign(attempt, { sent: false, closing: false, withdrawn: null, mode: HOLD, hold });
      }
      return scope.run(attempt, async () => {
        let result;
        try {
          result = await work();
          if (attempt.closing && !attempt.sent && result?.success === false && result.error?.code === 'internal_error') return closingAnswer();
          if (attempt.withdrawn && !attempt.sent && result?.success === false && result.data == null) return withdrawnAnswer(attempt);
          return result;
        } finally {
          await settleAttempt(attempt, result);
          if (hold !== undefined) endApprovalHold(hold);
        }
      });
    },
    // Resolves { request, requestText } when the wallet reached its approval ask, else { answer }: its own answer before it.
    async capture(work) {
      const attempt = newAttempt(undefined, CAPTURE);
      const answer = await scope.run(attempt, work);
      return attempt.capture ?? { answer };
    },
    // Releases what a request's earlier decision left held and unsent.
    async releaseUnsent(request) {
      if (provenWithheldVet(request)) await approve.releaseUnsent?.(request, 'never-executed');
      else await approve.releaseUnsent?.(request);
    },
    // Decides a request again after releasing what its earlier decision left held.
    async redecide(request) { await this.releaseUnsent(request); return this.decide(request, JSON.stringify(request)); },
    // Resolves { approval } (a hold) for an accepted decision, else { answer } with the attempt settled released.
    async decide(request, requestText, authorize) {
      const attempt = newAttempt(authorize);
      let accepted, failure;
      // The ask ends when the approval cell's end signal aborts or the request's own check stops answering true.
      try { accepted = await runAheadApproval({ signal: approve.endSignal, authorize }, () => scope.run(attempt, () => ask(request))); } catch (error) { failure = error; }
      if (accepted === true && failure === undefined) return { approval: createApprovalHold({ requestText, attempt, stopped, settle: settleAttempt, settleSent: settleSentAttempt }) };
      await settleAttempt(attempt, undefined);
      return { answer: decisionAnswer(attempt, failure) };
    },
  };
}

// The journal with each broadcast-started record marked as sent in the request that writes it.
const issuingJournal = (journal, approvalAttempt) => ({ ...journal, put: (key, value) => { approvalAttempt.issuing(value); return journal.put(key, value); } });

// The one member of a request's second argument: exactly { authorize } (a function) or, where `approval` is allowed, exactly
// { approval }. Anything else is a TypeError.
function soleOption(options, approval) {
  const keys = options !== null && typeof options === 'object' ? Reflect.ownKeys(options) : [];
  if (keys.length === 1 && keys[0] === 'authorize') {
    if (typeof options.authorize !== 'function') throw new TypeError('authorize must be a function');
    return { authorize: options.authorize };
  }
  if (approval && keys.length === 1 && keys[0] === 'approval') return { approval: options.approval };
  throw new TypeError(approval ? 'a wallet request takes at most { authorize } or { approval }' : 'approveAhead takes at most { authorize }');
}

// A request's second argument, when given, is exactly { authorize } (a function). Only a sendTransaction may carry it: only a
// transaction signature passes the effect gate, where the check runs right before the key signs. The guarded request is
// passed on as { method, params }, so the method the check was accepted for is the one the session runs.
// It may instead be exactly { approval }, a hold approveAhead gave: the request then runs once on it, only for those bytes.
function guardedRequest(wallet, approvalAttempt, network) {
  return async (input, options) => {
    if (input?.method === SEND) network.assertWrite();
    else network.assertSame();
    if (options === undefined) return approvalAttempt.run(() => wallet.request(input));
    const { authorize, approval } = soleOption(options, true);
    const { method, params } = input ?? {};
    if (method !== SEND) return refused('not-authorized', `only a sendTransaction can carry ${authorize ? 'authorize' : 'an approval'}; nothing was asked, signed or sent`);
    return approvalAttempt.run(() => wallet.request({ method, params }), authorize, approval);
  };
}

// The approval of a sendTransaction before its effect pass: the kit guard and a synchronous stop read, the capture of the exact
// request the wallet presents, the same checks again, then the decision on that request.
function aheadApproval(wallet, approvalAttempt, stopped, network) {
  return async (input, options) => {
    const { authorize } = options === undefined ? {} : soleOption(options, false);
    const { method, params } = input ?? {};
    if (method !== SEND) return { answer: refused('not-authorized', 'only a sendTransaction can be approved before its pass; nothing was asked, signed or sent') };
    const beforeAsking = () => { network.assertWrite(); assertKitOperationAdmitted('approveAhead'); assertNotStoppedNow(stopped); };
    beforeAsking();
    const captured = await approvalAttempt.capture(() => wallet.request({ method, params }));
    if (captured.answer !== undefined) return { answer: captured.answer };
    beforeAsking();
    return approvalAttempt.decide(captured.request, captured.requestText, authorize);
  };
}

// The composition's walletFactory with every request run as an approval attempt, carrying its own signing check, and the
// selected journal marking issuance. Each view says it runs that check (guardsSigning), and takes approvals before a pass
// (approveAhead).
function approvedWalletFactory(walletFactory, approvalAttempt, stopped, network) {
  return (options = {}) => {
    const selected = options.anchorJournal;
    if (selected !== undefined && typeof selected?.put !== 'function') throw new TypeError('the wallet factory needs an anchor journal');
    const wallet = walletFactory(selected === undefined ? options : { ...options, anchorJournal: {
      ...issuingJournal(selected, approvalAttempt),
      async get(key) {
        const row = await selected.get(key);
        return row?.stage === 'expired' && expiredCommitment(row) ? undefined : row;
      },
    } });
    return Object.freeze({ ...wallet, guardsSigning: true, request: guardedRequest(wallet, approvalAttempt, network), approveAhead: aheadApproval(wallet, approvalAttempt, stopped, network),
      // The approval, before a resume's pass, of a request the ledger recorded as approved earlier: a new decision on that exact
      // request, resolved as approveAhead resolves it. With preReleased the caller has checked unused lines under lock.
      approveRecorded: async (request, { preReleased = false } = {}) => {
        network.assertWrite();
        assertKitOperationAdmitted('approveRecorded');
        assertNotStoppedNow(stopped);
        return preReleased ? approvalAttempt.decide(request, JSON.stringify(request)) : approvalAttempt.redecide(request);
      },
      // Releases unused lines, or an asked line during its proven Vet cleanup.
      releaseRecordedUnsent: async (request) => { network.assertWrite(); assertKitOperationAdmitted('releaseRecordedUnsent'); return approvalAttempt.releaseUnsent(request); } });
  };
}

// Append the network guard and the request's signing check to each array of synchronous checks.
// The client refuses other values unchanged.
const passWithRequestCheck = (effectPass, check, network) => options => {
  const copy = { ...options };
  if (Array.isArray(copy.synchronousChecks)) copy.synchronousChecks = [...copy.synchronousChecks, () => { network.assertWrite(); return true; }, check];
  return effectPass(copy);
};

// The client's payment-evidence adapter with the kit operation guard and network guard checked at each effect call; its two reads are passive.
function kitGuardedAdapter({ paymentEvidenceAdapter: adapter, internalCauseOf }, network) {
  let reported, held;
  // Only the proof's own build and transaction identify this hold. Keep node replies out of diagnostics.
  function buildHold(error, hash) {
    if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) return;
    const proof = error?.cause?.cause;
    if (proof?.code !== FATE_UNPROVEN || proof.cause?.message !== `the node build ${QUALIFIED_LEGACY_ROOM1_COMMIT} has no last block for a signed write, so ${hash} stays held there`) return;
    const message = `Build e6af8f4 has no last block for a signed write. Keep the data directory. Check hash ${hash} until it runs or a qualified build proves its end.`;
    if (reported !== hash) {
      process.stderr.write(`Seller wallet held. ${message}\n`);
      reported = hash;
    }
    if (proof.unsentHash !== hash && proof.closedHash !== hash) return new OperationError(FATE_UNPROVEN, message);
    // A refusal of the retained bytes, never sent or closed after a send, still reports the build and the exact hash.
    held = { hash, message, closed: proof.closedHash === hash };
    return undefined;
  }
  // The caller keeps its code and the refusal as the cause; only the text names the build.
  function withBuildReason(error, hash) {
    const codes = ['confirm_rejected', 'outcome_unknown', ...(held?.closed ? ['retained_transaction_invalid'] : [])];
    if (held === undefined || held.hash !== hash || !codes.includes(error.code)) return error;
    return Object.defineProperty(new OperationError(error.code, held.message, error.details), 'cause', { value: error });
  }
  return Object.freeze({ ...adapter,
    async readTransactionState(...args) {
      const answer = await adapter.readTransactionState(...args);
      held = undefined;
      const cause = answer.state === 'pending' && buildHold(internalCauseOf(answer), args[0]?.txHash);
      if (held) Object.defineProperty(answer, 'confirmationWaitReason', { value: held.message });
      return cause ? Object.defineProperty(answer, 'cause', { value: cause }) : answer;
    },
    async approveAhead(...args) {
      network.assertWrite();
      assertKitOperationAdmitted('paymentEvidenceAdapter.approveAhead');
      try { return await adapter.approveAhead(...args); } catch (error) {
        if (error?.code === 'signer_lane_busy') buildHold(error.cause, error.details?.hash);
        throw error;
      }
    },
    signCreate: async (...args) => { network.assertWrite(); assertKitOperationAdmitted('paymentEvidenceAdapter.signCreate'); return adapter.signCreate(...args); },
    async approveSendAhead(...args) {
      network.assertWrite();
      assertKitOperationAdmitted('paymentEvidenceAdapter.approveSendAhead');
      try { return await adapter.approveSendAhead(...args); } catch (error) { throw withBuildReason(error, args[0]?.txHash); }
    },
    async broadcast(...args) {
      network.assertWrite();
      assertKitOperationAdmitted('paymentEvidenceAdapter.broadcast');
      try { return await adapter.broadcast(...args); } catch (error) { throw withBuildReason(error, args[0]?.txHash); }
    } });
}

// The composition's withheld-broadcast reopen with the kit operation guard checked at `register`, `registerListingSignedHeld` and
// `reopen`; `eligibility` is a read.
function kitGuardedReopen(withheldReopen, network) {
  return Object.freeze({ eligibility: withheldReopen.eligibility,
    register: (scope) => { network.assertWrite(); assertKitOperationAdmitted('withheldReopen.register'); return withheldReopen.register(scope); },
    registerListingSignedHeld: (scope) => { network.assertWrite(); assertKitOperationAdmitted('withheldReopen.registerListingSignedHeld'); return withheldReopen.registerListingSignedHeld(scope); },
    reopen: async (request) => { network.assertWrite(); assertKitOperationAdmitted('withheldReopen.reopen'); return withheldReopen.reopen(request); } });
}

// The effect gate's first step in every pass, over the composition's observer and transport (a call before it exists refuses).
function qualificationStep({ admission, readDeploymentEvidence, clock = { now: () => Date.now() } }, compositionOf) {
  return async ({ phase, signal }) => {
    const composition = compositionOf();
    if (composition === undefined) throw new OperationError('deployment_unqualified', 'the seller composition is not built yet', 'node_build_unavailable');
    return assertQualifiedDeployment({ phase, signal, binding: admission.binding, currentLocal: admission.currentLocal, observer: composition.observer,
      source: composition.transport, readDeploymentEvidence, clock });
  };
}

// Verified deployment observation of the serving connection for the payment-evidence fate proof on legacy builds.
function qualifiedBuildReader({ admission, readDeploymentEvidence, clock = { now: () => Date.now() } }, compositionOf) {
  return async ({ signal } = {}) => {
    const composition = compositionOf();
    if (composition === undefined) throw new OperationError('deployment_unqualified', 'the seller composition is not built yet', 'node_build_unavailable');
    return readQualificationObservation({ binding: admission.binding, currentLocal: admission.currentLocal, observer: composition.observer,
      source: composition.transport, readDeploymentEvidence, clock, signal });
  };
}

async function composeWallet(options, opened) {
  // The journal module needs node:sqlite, so it loads here, after the guard, the Node floor and the ownership checks, and
  // never when the package root is imported.
  const { openDurableWalletJournal } = await import('@kynesyslabs/dacs-client/wallet/durable-journal');
  const { admission, owner, dataDirectory, journalMode, stateLock, signer, keyRecord, approve, approvalMode, clock, publications, stopped, assertLocalEffectAdmission, feeCeilingOs, diagnostics } = options;
  const stateOwnership = { directory: dataDirectory, held: () => stateLock.held() };
  const approvalAttempt = createApprovalAttempt(approve, diagnostics, stopped, clock);
  // The host imports this wallet while the approval module is still initializing.
  const [COMPOSITION_JOURNAL, ARTIFACT_JOURNAL] = SELLER_ISSUANCE_JOURNALS;
  const compositionJournal = openJournal(openDurableWalletJournal, dataDirectory, COMPOSITION_JOURNAL, journalMode, opened);
  const artifactJournal = openJournal(openDurableWalletJournal, dataDirectory, ARTIFACT_JOURNAL, journalMode, opened);
  await releaseAbandonedJournalLocks({ journal: artifactJournal, stateOwnership });
  let composition;
  const qualify = qualificationStep(options, () => composition);
  const readQualifiedBuild = qualifiedBuildReader(options, () => composition);
  const commitments = guardCommitmentPasses(issuingJournal(compositionJournal, approvalAttempt), artifactJournal, createEffectHistoryReader(compositionJournal));
  composition = await createNodeSellerComposition({ admission, owner, journal: commitments.journal, key: mnemonicCopy(keyRecord),
    approve: approvalAttempt.approve, clock, stopped, assertLocalEffectAdmission, feeCeilingOs, qualify, readQualifiedBuild,
    publications, approveConfirmedWrite: approvalMode === 'policy' ? approve.confirm : null, stateOwnership, paymentEvidenceApproval: approve.retained });
  opened.push(() => composition.close());
  const address = composition.wallet.getPublicAccount().address;
  if (claimForAddress(address) !== signer.claim) throw new SellerKeyError('seller_key_claim_mismatch');
  const network = rememberNetwork();
  return Object.freeze({
    address,
    walletFactory: approvedWalletFactory(composition.walletFactory, approvalAttempt, stopped, network),
    sourceCapability: composition.transport,
    observer: composition.observer,
    effectPass: passWithRequestCheck(composition.effectPass, (gate) => {
      commitments.check();
      return approvalAttempt.signingCheck(gate);
    }, network),
    runInEffectPass: (handle, work) => commitments.run(() => composition.runInEffectPass(handle, work)),
    artifactJournal,
    journalRoom: createWalletJournalRoom({ transportJournal: compositionJournal, artifactJournal, dataDirectory,
      filingApprovals: approve.filingApprovals && (() => { network.assertWrite(); return approve.filingApprovals(); }),
      artifactKinds: publications?.demoArtifactPublication?.artifactKinds ?? [] }),
    paymentEvidenceAdapter: kitGuardedAdapter(composition, network),
    withheldReopen: kitGuardedReopen(composition.withheldReopen, network),
    qualify,
    readBalance: (owner = address) => readBalanceOf(composition.transport, owner),
    close: () => closeAll(opened),
  });
}

/**
 * Builds the seller's Node wallet through the client's Node composition, held while purchase actions are held. Checks, in order and before anything in
 * `dataDirectory` is opened: the kit operation guard, the Node floor, and `stateLock` (the `acquireSellerStateLock(dataDirectory)`
 * result, still held). It then opens the composition and artifact journals (`journalMode` 'create' on the first start, 'open'
 * after), removes the artifact journal's lock rows of dead holders with the same ownership proof (the composition does the same
 * for its journal), parses `keyRecord` (the `dacs-seller-key/v1` bytes) with the real BIP-39 check and hands the client a
 * detached copy of the mnemonic, then checks the session's claim against `signer.claim`. `approve` is the composed seller
 * approval: its `retained` member is the payment-evidence ledger, and its `confirm` is the confirmed-write policy in
 * `approvalMode` 'policy' (none in 'manual'). Every request of `walletFactory` runs as one approval attempt: the requests `approve`
 * accepts are settled in its ledger when the request ends, released if nothing was written to the transport journal or to the
 * journal selected for the factory as a broadcast-started record and no line saved as asked had its confirmation requested, spent if the
 * transport proved inclusion or the node refused the broadcast, and unknown (the hold stays) otherwise. Before the key signs an approved
 * request, a ledger that keeps sign lines saves it as asked (wallet-asks.mjs), in the same synchronous run; when it cannot, nothing is signed. `keyRecord` is zero-filled on every outcome. Each failure's code, and each
 * settlement failure's, goes to `diagnostics` only as `sellerDiagnostic(code)`, and whatever it opened is closed.
 * Each `walletFactory` view says `guardsSigning: true`. Its `request(input, { authorize })` asks `authorize()` (never awaited)
 * as the approval answer `true` returns, and again right before each transaction signature of that request; it is not asked
 * at confirmTx or broadcastTx. Any answer but exactly `true` resolves `not-authorized` with nothing signed or sent, and the
 * accepted request is settled released. Only a sendTransaction may carry `authorize` (any other method resolves `not-authorized`
 * before approval), and a second argument that is not exactly `{ authorize: function }` or `{ approval }` rejects TypeError before
 * approval. A view's `approveAhead(input, { authorize })` approves a sendTransaction before its pass, with no pass, lane or fence
 * held: after the kit guard and a synchronous `stopped()` read it runs the request up to its approval ask (nothing is signed or
 * sent), checks both again and asks `approve` about that exact request. It resolves `{ approval }`, a hold that
 * `request(input, { approval })` uses once and only for the same bytes, or `{ answer }` (the wallet's answer before its ask, or
 * user_rejected, not-authorized, operator_closing, sign-authorization-open, or a thrown approval error's code). It rejects
 * KitOperationGuardError, OperationError seller_stopped, or stop_check_invalid when `stopped` does not answer a boolean
 * synchronously (so such a check refuses every CREATE before anything is asked), and TypeError for options but `{ authorize }`.
 * The optional `assertLocalEffectAdmission`, the host's synchronous local admission, goes to the composition, whose effect checks
 * call it last before each signer and transport call (see createNodeSellerComposition).
 * `readDeploymentEvidence({signal})` (required; a TypeError before anything opens) feeds `qualify({phase, signal})`, assertQualifiedDeployment
 * over the composition's observer and transport, which the effect gate awaits first before each signature and confirmTx and broadcastTx.
 * Resolves `{address, walletFactory, sourceCapability, observer, effectPass, runInEffectPass, artifactJournal, journalRoom, paymentEvidenceAdapter,
 * withheldReopen, qualify, readBalance(), close()}`; `journalRoom` is the room of the two journals (createWalletJournalRoom); `effectPass` adds the current request's signing check last to every pass's `synchronousChecks`.
 * `paymentEvidenceAdapter` is the composition's payment-evidence adapter, whose four effect members check the kit operation guard
 * (kit_operation_guard_off) at each call. `withheldReopen` is the composition's `{register, registerListingSignedHeld, reopen, eligibility}`
 * for the artifact anchor and the Listing command's retained send only: `register`, `registerListingSignedHeld` and `reopen` check the
 * kit operation guard at each call, and `eligibility` is a read. The wallet-session
 * port keeps it off the session.
 * `readBalance` resolves `{address, balanceOs}`. `close()` closes what this opened; the host keeps `owner`.
 * Throws KitOperationGuardError (kit_operation_guard_off), OperationError (runtime_unsupported, state_ownership_required with its
 * cause), TypeError for a malformed option (`walletFactory` also for a selected `anchorJournal` without `put`), SellerKeyError (seller_key_format_invalid, seller_key_claim_mismatch), a journal's
 * refusal, or the composition's own error. `readBalance` rejects seller_balance_unavailable (cause kept) or seller_balance_invalid.
 */
export async function createSellerNodeWallet(options) {
  try {
    assertKitOperationAdmitted('createSellerNodeWallet');
    if (!runtimeSupported(process.version)) throw new OperationError('runtime_unsupported', `the seller's Node wallet needs Node ^22.22.2 || ^24.15.0; this is ${process.version}`);
    assertStateOwnership(options.dataDirectory, options.stateLock);
    checkModes(options);
    const opened = [];
    try {
      return await composeWallet(options, opened);
    } catch (error) {
      await closeAll(opened).catch(() => { /* the construction error is the one to report */ });
      throw error;
    }
  } catch (error) {
    reportDiagnostic(options.diagnostics, error);
    throw error;
  } finally {
    if (options?.keyRecord instanceof Uint8Array) options.keyRecord.fill(0);
  }
}
