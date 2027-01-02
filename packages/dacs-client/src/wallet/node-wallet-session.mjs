import { BUYER_RECORD_KIND, hasBuyerRecord, matchesBuyerRecord } from './buyer-record-create.mjs';
// The client's Node wallet session, held while purchase actions are held: the reviewed SDK wallet session on Node demosdk,
// whose only route to the node is the client's native transport in the same process (no socket of its own, no SDK retry, one
// RPC-authentication stamp source). Every `wallet.request` passes the admission wrapper, which refuses it while purchase actions are held.
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { canonicalize } from '@kynesyslabs/dacs';
import { assertTp1Binding, bindTp1Profile } from '@kynesyslabs/dacs/wire';
import { activeRig, networkIdentityRecord, rememberNetwork, selectedRig, trackNetworkWrite } from '../util/network-selection.mjs';
import { isTp1AuthorityLabel } from '../dacs/tp1-authority-label.mjs';
import { assertPurchaseActionsAdmitted } from '../dacs/action-admission.mjs';
import { authorityLabel, isTp1AuthorityToken, registerTp1Token, tp1AdmissionOf } from '../dacs/tp1-authority-token.mjs';
import { AUTHORITY_READ_DEADLINE_MS, POSITIVE_OS_AMOUNT, admitPublicFactory, notAdmittedError, purchaseActionsAdmitted } from '../public-admission.mjs';
import { OperationError } from '../client-errors.mjs';
import { checkBuyerSignature, paymentAgreement } from './buyer-signature.mjs';
import { keyCallLane } from './wallet-lane.mjs';
import { claimForAddress } from '../signatures.mjs';
import { bindProofRoute } from '@kynesyslabs/dacs/substrate';
import { observeWithDeadline, OutboundError, settleOnAbort } from '../util/http.mjs';
import { checkSignedRoute, readNetworkInfo, sameAddress } from './node-wallet-http.mjs';
import { NODE_WALLET_NETWORK, approvedSourcePolicy, checkConstruction, fail, readExpectedPins } from './approved-record-pins.mjs';
import { claimAnsweredDuring, createAuthorityReader } from './authority-reader.mjs';
import { SESSION_CHECK_UNAVAILABLE, sessionSignatureCheck } from './purchase-peers.mjs';
import { registerWalletBinding, tieWalletBinding } from './journal-identity.mjs';
import { createDevnetAgreementTransport, createDevnetDeliveryTransport, createDevnetDemoTransport } from './devnet-native-transport.mjs';
import { createHeldTransportFacade } from './held-transport-facade.mjs';
import { duringPayment, paymentKeyCall } from './payment-key.mjs';
import { directKeyCall, noteSigningReadFailure, withOpenCreate } from './key-calls.mjs';
import { markNotSent } from './not-sent-refusal.mjs';
import { finalizeEffectBoundary } from './shared-wallet-effect-boundary.mjs';
import { createReopenGrants } from './withheld-reopen-grants.mjs';
import { createNodeAuthorityCapability } from './node-authority-capability.mjs';
import { createObservedSignatureDomain, hasTransactionHashShape, isDacsProof, namesTransactionHash, readableSigningNetwork, signsTransactionHash } from './node-signing-inputs.mjs';
import { loadNodeDemos } from './node-demos-loading.mjs';
import { createNodeObserver, withinAuthorityDeadline } from './node-observer.mjs';
import { createPaymentEvidenceCreateAdapter } from './node-payment-evidence-adapter.mjs';
import { assertCurrentAuthorization, holdLimitMs, isPassContext, passContext, runInPassContext, waitForHost } from './pass-context.mjs';
import { createSignerReservations } from './signer-reservation.mjs';
import { createKeystoreWalletOpener } from './keystore-wallet-opener.mjs';
import { createPaidApproval, createRequestFeeLimit, readableFees, readSigningHead, startApprovalTimer } from './paid-approval.mjs';
import { confirmationTransaction as projectConfirmationTransaction } from './payload-helpers.mjs';
import { createDevnetAgreementWalletTransport, createRigAgreementWalletTransport, createSdkWalletSession, EmbeddedWalletError, normalizeMnemonic, projectPaidWrite } from '../public/portal/embedded-wallet/sdk-provider.mjs';
import { NodeRpcFailure, readCanonicalRoot, createRpcStampSource } from './node-rpc-stamp-source.mjs';
export { createRpcStampSource } from './node-rpc-stamp-source.mjs';

// A comparison value inside the descriptor only: `_doPost` checks the URL it is given equals the
// descriptor's `rpcUrl` and never fetches it, and `bindingRelay` replaces the binding fetches.
const NODE_WALLET_RELAY_ORIGIN = 'https://node-wallet.invalid';
const TRANSPORT_AUTHORITY = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/, BUYER_CLAIM = /^did:demos:agent:[0-9a-f]{64}$/;
const PASSIVE_METHODS = ['getPublicAccount', 'getWriteProfile', 'isLocked', 'lock'];
const PAYMENT_EVIDENCE_APPROVAL_MEMBERS = ['prepare', 'open', 'reopen', 'confirm', 'settle'];
const RPC_INVALID = 'node_wallet_rpc_invalid';
const STAGE_BEFORE_TAKE = 'before_take';
const STAGE_NOT_DISPATCHED = 'not_dispatched';
const STAGE_DISPATCHED_NO_ACK = 'dispatched_no_ack';
const OS_AMOUNT = /^(?:0|[1-9][0-9]*)$/;
// The `extra` values of a JSON-RPC `execute` body that put a transaction in front of the node; the gate runs at each.
const GATED_EXECUTE_STAGES = ['confirmTx', 'broadcastTx'];
const TP1_LABEL_PREFIX = 'TP1-';
const TP1_LABEL_DIGEST_LENGTH = 32;
// The error each failed request's closed envelope was made from, keyed by that envelope object.
const causes = new WeakMap();
const recordCause = (envelope, error) => { causes.set(envelope, error); };
const internalCauseOf = envelope => causes.get(envelope);
const refuseContent = cause => new EmbeddedWalletError('payload_mismatch', 'the finalized transaction differs from what was approved; nothing was signed', { cause });

// Each lease an owner hands out and has not yet seen released; `release` removes it.
const liveLeases = new WeakSet(), passFence = new AsyncLocalStorage(), sellerReservations = new WeakMap();
const transportOwners = new WeakSet(), qualificationSources = new WeakMap();
const QUALIFICATION_PUBLICATIONS = Object.freeze(['settlementPublication', 'deliveryPublication', 'demoArtifactPublication']);

/**
 * Returns the transaction as signed from a node confirmation's `data`, or `null` when malformed.
 * Resolves the active rig profile per call: validates and strips `attrs` under a profile, and refuses `attrs` without one.
 */
export function confirmationTransaction(data) {
  const rig = Boolean(activeRig()), tx = projectConfirmationTransaction(data, rig);
  return rig || (tx !== null && typeof tx === 'object' && !Array.isArray(tx) && !Object.hasOwn(tx, 'attrs')) ? tx : null;
}

/** Whether the node took the broadcast write `hash` into its pool, by the node's whole `answer`; false for every other answer, whose outcome is unknown. */
export { broadcastTaken } from './payload-helpers.mjs';

/** Makes the context of a job pass for `effectPass({..., context})`; see `pass-context.mjs`. */
export { passContext } from './pass-context.mjs';
/** The key-free Agreement relay view and pure public Agreement profile; see `keyless-agreement-transport.mjs`. */
export { createKeylessAgreementTransport, keylessAgreementProfile } from './keyless-agreement-transport.mjs';
/** Dead-holder journal lock cleanup (`signer-reservation.mjs`) and bounded JSON node read (`node-wallet-http.mjs`). */
export { releaseAbandonedJournalLocks } from './signer-reservation.mjs';
export { fetchBoundedNodeJson } from './node-wallet-http.mjs';
/** Capability identity checks and transport profile/publication constants, re-exported from one source. */
export { isDevnetAgreementTransport, isDevnetSettlementTransport, isDevnetDemoTransport,
  DEVNET_AGREEMENT_PROFILE, DEVNET_AGREEMENT_KIND, DEVNET_AGREEMENT_SOURCE, DEVNET_SETTLEMENT_KIND, DEVNET_SETTLEMENT_POLICY,
  DEVNET_DELIVERY_KIND, DEVNET_DELIVERY_POLICY, DEVNET_DEMO_ARTIFACT_KIND, DEVNET_DEMO_ARTIFACT_POLICY, DEVNET_DEMO_ARTIFACT_TYPES } from './devnet-native-transport.mjs';
/** The held facade over a registered transport, with its optional per-send relay check. */
export { createHeldTransportFacade } from './held-transport-facade.mjs';
/** The keyless relay of a buyer wallet's own signed payment or Agreement CREATE. */
export { createKeylessSignedRelayTransport } from './keyless-signed-relay.mjs';
/** The keyless source capability of a server-side purchase, with no key and no send. */
export { createKeylessPurchaseSource } from './keyless-purchase-source.mjs';
/** The keyless read-only settlement source the native payment evidence consumer reads. */
export { createKeylessEvidenceSource } from './keyless-evidence-source.mjs';
/** The seller's read-only reader of a buyer's Agreement over a caller's SR-2 reader. */
export { createSellerSr2AgreementAnchor } from '../dacs/seller-sr2-agreement-consumer.mjs';
/** The binding id a network binder records for a pin `{network, chainIdentity, pinVersion, endpoint, transportAuthority}`. */
export { bindingId as demosNetworkBindingId } from '../dacs/network-binding.mjs';

// `approveAhead`, `approveSendAhead`, `signCreate` and `broadcast` are active: each call refuses profile_not_admitted while held and checks the binding before it runs.
// The two reads are passive and keep working while held.
function createHeldAdapter(admission, adapter) {
  const wrapped = admitPublicFactory(() => adapter, { passive: ['readAccountNonce', 'readTransactionState'], purchase: true })({ admission });
  return Object.freeze(Object.fromEntries(Object.entries(wrapped).filter(([name]) => name !== 'actionsAdmitted')));
}

/**
 * Returns the owner of the one connection to `endpoint`: `{local, currentLocal(), getContext(), acquireConnectionFence(claim), fetchImpl, close()}`.
 * Fences are granted one at a time in request order; `release` frees a fence once. Inside `runInEffectPass`, an acquisition shares the pass's own fence
 * and is granted at once; its `release` frees nothing. `fetchImpl` reaches only the endpoint origin and refuses redirects.
 * `chainIdentity` is the chain identity the caller pins for this connection, if any. Throws OperationError(transport_mismatch) for an endpoint
 * `canonicalNodeEndpoint` refuses under it (a canonical root over https, or over plain http only when it is the approved TP-1 chain identity)
 * or an authority that is not a plain token. An owner over plain http serves reads only (the observer and the authority capability):
 * the sessions below refuse it with transport_mismatch before any key or signature. `endpoint` must be one node: several nodes behind one
 * address can be at different blocks, and their answers together are not one proof about a signed write. After `close()`,
 * `currentLocal`, `getContext`, `fetchImpl` and `acquireConnectionFence` throw transport_closed and queued waiters are rejected.
 */
export function createNodeTransportOwner({ endpoint, transportAuthority, fetchImpl = globalThis.fetch, chainIdentity } = {}) {
  const url = readCanonicalRoot(endpoint, chainIdentity);
  if (typeof transportAuthority !== 'string' || TRANSPORT_AUTHORITY.exec(transportAuthority)?.[0] !== transportAuthority || typeof fetchImpl !== 'function') fail('transport_mismatch');
  const network = rememberNetwork(), local = Object.freeze({ endpoint, transportAuthority, connectionId: randomUUID() });
  const context = Object.freeze({ network: NODE_WALLET_NETWORK, ...local });
  const held = new Set();
  let closed = false, tail = Promise.resolve();
  const currentLocal = () => { network.assertSame(); if (closed) fail('transport_closed'); return local; };
  async function acquireConnectionFence() {
    currentLocal();
    // Inside an effect pass that holds this owner's fence, the transport's own acquisitions share it; its release frees nothing.
    if (held.has(passFence.getStore())) return Object.freeze({ context, release() {} });
    const preceding = tail;
    let unlock;
    tail = new Promise(resolve => { unlock = resolve; });
    await preceding;
    if (closed) { unlock(); fail('transport_closed'); }
    const lease = Object.freeze({ context, release() {
      if (!liveLeases.delete(lease)) return;
      held.delete(lease);
      unlock();
    } });
    liveLeases.add(lease); held.add(lease);
    return lease;
  }
  const route = bindProofRoute(currentLocal, chainIdentity, signal => readNetworkInfo(endpoint, owner.fetchImpl, signal));
  const owner = Object.freeze({ ...route, local, currentLocal, getContext: () => { currentLocal(); return context; }, acquireConnectionFence,
    fetchImpl(input, init) {
      currentLocal();
      if (new URL(input).origin !== url.origin) fail('transport_mismatch');
      return Promise.resolve(fetchImpl(input, { ...init, redirect: 'error' })).then(response => sameAddress(input, response));
    },
    close() { closed = true; for (const lease of held) lease.release(); } });
  transportOwners.add(owner);
  return owner;
}

/** The fence-free, read-only observer of a node owner's connection; see `node-observer.mjs`. */
export { createNodeObserver } from './node-observer.mjs';

export { createNodeAuthorityCapability, listsWithin } from './node-authority-capability.mjs';

/**
 * Returns the label `TP1-` plus the first 32 hex digits of `binding.recordDigest`, which is stable across restarts and connections.
 * Throws tp1_binding_required when the digest does not yield a canonical label. A label names an authority and grants none.
 */
export function tp1AuthorityLabel(binding) {
  const label = TP1_LABEL_PREFIX + String(binding?.recordDigest).slice(0, TP1_LABEL_DIGEST_LENGTH);
  if (!isTp1AuthorityLabel(label)) fail('tp1_binding_required');
  return label;
}

/**
 * Resolves a frozen token {label}, registered for `binding`, once the wire's binding check passes for `binding` on `currentLocal()` within 10 s and the
 * connection is unchanged afterwards. Rejects tp1_binding_required (a missing binding or reader), the wire's binding refusal codes, tp1_local_binding_changed or
 * tp1_authority_timeout (cause kept). A token is not current authority: every effect still runs its own checks.
 */
export async function admitTp1Authority({ binding, currentLocal } = {}) {
  if (!binding || typeof currentLocal !== 'function') fail('tp1_binding_required');
  const local = currentLocal();
  const claim = await claimAnsweredDuring(() => withinAuthorityDeadline(({ signal }) => settleOnAbort(assertTp1Binding(binding, local), signal)));
  if (canonicalize(currentLocal()) !== canonicalize(local)) fail('tp1_local_binding_changed');
  const token = Object.freeze({ label: tp1AuthorityLabel(binding) });
  registerTp1Token(token, { binding, assertAdmitted: assertPurchaseActionsAdmitted, claim });
  return token;
}

/**
 * Ties a host session's admitted `binding` to its open durable `journal` and its `buyer` claim, so that a later run over the same journal can go on with
 * the purchases it starts. Synchronous; reads, signs and sends nothing. `owner` is the object `createNodeTransportOwner` returned and `authority` the token
 * `admitTp1Authority` gave for `binding`. Returns a frozen `{release()}`, the only way to end the tie. The codes of its refusals are in the README ("Host purchase sessions").
 */
export function tieBuyerJournal({ owner, authority, binding, journal, buyer } = {}) {
  if (!transportOwners.has(owner)) fail('buyer_tie_owner_unknown');
  let local; try { local = owner.currentLocal(); } catch (cause) { fail('buyer_tie_owner_closed', cause); }
  const admission = tp1AdmissionOf(authority);
  if (!admission || admission.binding !== binding) fail('buyer_tie_binding_unadmitted');
  if (canonicalize(binding.local) !== canonicalize(local)) fail('buyer_tie_connection_mismatch');
  if (typeof buyer !== 'string' || !BUYER_CLAIM.test(buyer) || (admission.claim !== undefined && admission.claim !== buyer)) fail('buyer_tie_buyer_mismatch');
  const tie = tieWalletBinding({ owner, binding, journal, buyer });
  return typeof tie === 'string' ? fail(tie) : tie;
}

/**
 * Returns the owner's read-only observer, registered publication source and currentLocal after TP-1 admission.
 * A refused binding registers nothing. This works while purchase actions are held and needs no wallet or journal.
 */
export async function createQualificationObserverSource({ owner, binding, clock } = {}) {
  if (!transportOwners.has(owner)) fail('transport_mismatch');
  const { currentLocal } = owner;
  const { label } = await admitTp1Authority({ binding, currentLocal });
  const observer = createNodeObserver({ owner, clock, reviewedNodeReplies: true });
  const source = Object.freeze(Object.fromEntries(QUALIFICATION_PUBLICATIONS.map(name => [name, Object.freeze({ authority: label })])));
  qualificationSources.set(source, Object.freeze({ binding, currentLocal, observer }));
  return Object.freeze({ observer, source, currentLocal });
}

/**
 * Returns true only for a `source` `createQualificationObserverSource` made, given the very `binding`, `currentLocal` and `observer`
 * it was made with; a copy, another owner's or binding's members, or a demo transport is false. Grants no effect.
 */
export function isQualificationObserverSource(source, { binding, currentLocal, observer } = {}) {
  const made = qualificationSources.get(source);
  return made !== undefined && made.binding === binding && made.currentLocal === currentLocal && made.observer === observer;
}

export { isTp1AuthorityToken, authorityLabel as capabilityAuthorityLabel }; // the token module's rule a capability constructor admits its authority by
export { readNodeAddressBalance } from './node-address-balance.mjs';
export { signedContentOf } from './used-number-proof.mjs';

/** Returns the label string of a token, or a canonical `TP1-` or `TEST-` label unchanged. Throws authority_unbound for anything else. */
export function authorityLabelOf(value) {
  if (isTp1AuthorityToken(value)) return value.label;
  if (typeof value === 'string' && (isTp1AuthorityLabel(value) || value.startsWith('TEST-'))) return value;
  return fail('authority_unbound');
}

const isOsAmount =value => typeof value === 'string' && OS_AMOUNT.test(value);
// Runs synchronously right before the inner signature. Returns the approved debit; a form other than `signatureDomain`'s is refused last, by `refuseForm`.
function checkFinalContent({ transaction, finalContent, signatureDomain }, message, refuseForm) {
  if (typeof transaction?.hash !== 'string' || !(message instanceof Uint8Array) || !namesTransactionHash(message, transaction.hash)) throw new Error('the signed message is not the transaction hash');
  if (createHash('sha256').update(JSON.stringify(transaction.content)).digest('hex') !== transaction.hash) throw new Error('the transaction hash is not the SHA-256 of its content');
  const debit = finalContent(transaction.content);
  if (!isOsAmount(debit?.totalDebitOs) || !isOsAmount(debit.feeDebitOs)) throw new Error('the finalized debit is not canonical OS amounts');
  if (BigInt(debit.feeDebitOs) > BigInt(debit.totalDebitOs)) throw new Error('the finalized fee debit exceeds the total debit');
  if (signsTransactionHash(message, transaction.hash, signatureDomain)) return debit;
  throw refuseForm(new Error('the signed message is not the transaction hash in the signature form in force'));
}

const refuseGate = (code, message, cause) => new EmbeddedWalletError(code, message, cause === undefined ? {} : { cause });
// A host step's own error keeps its code and becomes the cause; the session's sign catch then passes it on instead of sdk_error.
const gateRefusal = error => (error?.code === 'paid_approval_used' ? refuseGate(error.code, 'The outcome is open. Check the original purchase before any further action.', error)
  : error instanceof EmbeddedWalletError ? error
  : error instanceof OperationError && error.code === 'payment_time_too_short' ? refuseGate(error.code, error.message, error)
  : refuseGate(typeof error?.code === 'string' ? error.code : 'effect_gate_refused', 'the effect gate refused; nothing was signed or sent', error));
const assertSynchronousCheck = result => {
  if (typeof result?.then !== 'function') return;
  result.then(undefined, () => {});
  throw refuseGate('effect_gate_refused', 'a synchronous effect check must not be asynchronous');
};
const assertFeeWithinCeiling = ({ feeDebitOs }, ceilingOs) => {
  if (BigInt(feeDebitOs) > BigInt(ceilingOs)) throw refuseGate('write-fee-cap', 'the finalized fee is above the ceiling for this write; nothing was signed');
};
// The gated stage of a JSON-RPC `execute` body, or null for every other request (reads, other methods, a body that is not JSON).
const executeStageOf = body => {
  try {
    const request = JSON.parse(body), stage = request?.params?.[0]?.extra;
    return request?.method === 'execute' && GATED_EXECUTE_STAGES.includes(stage) ? stage : null;
  } catch { return null; }
};

/**
 * The pass bounds the authority, retained Agreement, height and final stop reads. After the last wait the gate
 * checks the fence, context, content, fees and buyer approval, then calls the key or transport synchronously.
 * A storage journal write repeats every synchronous check. Only local admission can mark a refusal not sent.
 */
function createEffectGate({ owner, expectedLocal, clock, qualify, passRequired, jobContextRequired, buyer, paymentSource, admitLocal }) {
  const scope = new AsyncLocalStorage(), passes = new WeakMap(), network = rememberNetwork(), rigSelection = selectedRig();
  const liveFence = fence => { try { return liveLeases.has(fence) && fence.context === owner.getContext(); } catch { return false; } };
  const effectPass = options => {
    const { fence, deadline, refreshAuthority, finalStop, synchronousChecks, feeCeilingOs, context = passContext(), onRequestRefusal = null, hold = null } = options ?? {};
    // Array.from turns a hole into undefined, which the function check below refuses.
    const checks = Array.isArray(synchronousChecks) ? Array.from(synchronousChecks) : [undefined];
    const remainingMs = typeof deadline === 'number' ? deadline - clock.now() : NaN;
    if (!liveFence(fence) || ![refreshAuthority, finalStop, ...checks].every(step => typeof step === 'function')
      || !(remainingMs > 0 && remainingMs <= AUTHORITY_READ_DEADLINE_MS) || typeof feeCeilingOs !== 'string' || !POSITIVE_OS_AMOUNT.test(feeCeilingOs)
      || !isPassContext(context) || (jobContextRequired && context.operationClass === null) || (onRequestRefusal !== null && typeof onRequestRefusal !== 'function')
      || (hold !== null && !(typeof hold.wait === 'function' && typeof hold.until === 'number' && hold.until - clock.now() > 0 && hold.until - clock.now() <= holdLimitMs(hold)))) fail('effect_pass_invalid');
    const handle = Object.freeze({}), ends = { at: deadline };
    passes.set(handle, Object.freeze({ fence, get deadline() { return ends.at; }, refreshAuthority, finalStop, synchronousChecks: Object.freeze(checks), feeCeilingOs, context, onRequestRefusal,
      hold: hold && Object.freeze({ wait: hold.wait, until: hold.until, release() { ends.at = Math.min(hold.until, clock.now() + AUTHORITY_READ_DEADLINE_MS); } }) }));
    return handle;
  };
  const released = phase => waitForHost(passes.get(scope.getStore()), { awaitStep, gateRefusal, passFence, phase });
  // The pass sees the same private cause as the session, including failures before provider dispatch.
  async function reportRefusal(answer, earlyFailure) {
    if (earlyFailure) recordCause(answer, new NodeRpcFailure(earlyFailure, STAGE_BEFORE_TAKE));
    const cause = internalCauseOf(answer), current = passes.get(scope.getStore());
    const onRefusal = current?.onRequestRefusal;
    if (cause !== undefined && onRefusal && liveFence(current.fence)) await onRefusal(cause);
    return answer;
  }
  // Admission and journal waits can consume a live pass before either paid request is taken.
  const takeRefusal = () => {
    const current = passes.get(scope.getStore());
    if (current && !(clock.now() < current.deadline)) return { code: 'tp1_authority_timeout', message: 'the effect pass deadline passed' };
  };
  const runInEffectPass = (handle, work) => {
    if (typeof work !== 'function') fail('invalid_params');
    const pass = passes.get(handle);
    return scope.run(handle, () => passFence.run(pass?.fence, () => pass ? runInPassContext(pass.context, work) : work()));
  };
  async function awaitStep(step, { deadline, phase, signal, timeoutCode }) {
    const late = cause => refuseGate(timeoutCode, 'the effect pass deadline passed', cause);
    const remainingMs = deadline - clock.now();
    if (remainingMs <= 0) throw late();
    let result;
    try { result = await observeWithDeadline(({ signal: stop }) => settleOnAbort(step({ phase, signal: stop }), stop), { timeoutMs: remainingMs, signal }); }
    catch (error) { throw error instanceof OutboundError && error.kind === 'timeout' ? late(error) : error; }
    if (clock.now() > deadline) throw late();
    return result;
  }
  // Returns the connection generation `qualify` observed, or undefined when none is installed, and the chain height read for a signature that names one.
  async function awaitSteps(pass, { phase, signal, signing, content }) {
    const run = (step, timeoutCode) => awaitStep(step, { deadline: pass.deadline, phase, signal, timeoutCode });
    const generation = qualify ? await run(qualify, 'deployment_unqualified') : undefined;
    await run(({ signal }) => checkSignedRoute(owner, paymentSource.pins.chainIdentity, signal, refuseGate), 'tp1_authority_timeout');
    await run(pass.refreshAuthority, 'tp1_authority_timeout');
    const payment = buyer && phase === 'sign' && content.type === 'native'
      ? await run(() => paymentAgreement(buyer, content), 'approval_unreadable') : null;
    const head = signing && await run(() => signing.readHead(), 'upstream_unavailable');
    await run(pass.finalStop, 'stop_check_timeout');
    return { generation, head, ...payment };
  }
  function admitSynchronously(pass, observed, { phase, askedTransaction, checkContent, content }) {
    const { generation, head } = observed;
    network.assertWrite();
    if (!purchaseActionsAdmitted()) throw notAdmittedError();
    const local = owner.currentLocal();
    if (canonicalize(local) !== canonicalize(expectedLocal) || (qualify && generation !== local.connectionId)) fail('tp1_local_binding_changed');
    if (pass && !liveFence(pass.fence)) fail('effect_pass_invalid');
    for (const check of pass?.synchronousChecks ?? []) assertSynchronousCheck(check({ phase, ...askedTransaction?.() }));
    if (pass) assertCurrentAuthorization(pass.context);
    const debit = checkContent?.(head);
    // An approved paid write names its pass ceiling; any other pass ceiling, higher or lower, is refused.
    if (debit?.requiredCeilingOs !== undefined && debit.requiredCeilingOs !== pass?.feeCeilingOs) throw refuseGate('paid_approval_mismatch', 'the effect pass fee ceiling is not the approved one; nothing was signed');
    if (pass && debit) assertFeeWithinCeiling(debit, pass.feeCeilingOs);
    if (buyer && phase === 'sign') checkBuyerSignature(buyer, content, observed, clock);
    // Only the host's own refusal is marked not sent; every other gate refusal keeps the record it had without the host.
    try { admitLocal(); } catch (error) { throw markNotSent(error); }
  }
  async function pass(request, inner) {
    try {
      const handle = scope.getStore(), current = passes.get(handle);
      if (handle === undefined && passRequired) throw refuseGate('effect_pass_required', 'an effect pass is required; nothing was signed or sent');
      if (handle !== undefined && !(current && liveFence(current.fence))) throw refuseGate('effect_pass_invalid', 'the effect pass is not registered to this composition or its fence is no longer live');
      let observed = current ? await awaitSteps(current, request) : {};
      if (!current && buyer && request.phase === 'sign' && request.content.type === 'native') {
        observed = await paymentAgreement(buyer, request.content);
      }
      if (observed.readStop) {
        const deadline = current?.deadline ?? clock.now() + AUTHORITY_READ_DEADLINE_MS;
        observed.plainStop = await awaitStep(observed.readStop, { deadline, phase: request.phase, signal: request.signal, timeoutCode: 'stop_check_timeout' });
      }
      const { signing, content } = request, direct = request.phase === 'sign' && !signing && directKeyCall(content, () => admitSynchronously(current, observed, request));
      const payment = request.phase === 'sign' && content.type === 'native';
      const check = () => admitSynchronously(current, observed, request);
      if (!direct && !payment) check();
      if (payment || direct || (signing?.saveKeyCall && content.type === 'storageProgram')) {
        const start = keyStarts => {
          if (current && clock.now() > current.deadline) throw refuseGate('stop_check_timeout', 'the effect pass deadline passed');
          admitSynchronously(current, observed, request);
          return { result: trackNetworkWrite(network, rigSelection, () => { keyStarts?.(); return inner(); }) };
        };
        if (payment) return (await paymentKeyCall(paymentSource, content, check, start, observed)).result;
        try {
          if (!direct) await signing.saveKeyCall(content);
          return (await (direct ? direct(start) : signing.withKeyCall(content, start))).result;
        } catch (error) { await signing?.abandon(content); throw error; }
      }
    } catch (error) { throw gateRefusal(error); }
    return trackNetworkWrite(network, rigSelection, () => inner());
  }
  // Only the reason to try again reaches the buyer; every other refusal keeps its closed answer.
  const sayRetry = work => { try { return work(); } catch (error) { throw error?.code === SESSION_CHECK_UNAVAILABLE ? refuseGate(error.code, error.message, error) : error; } };
  const sessionCheck = message => {
    const check = sayRetry(() => sessionSignatureCheck(buyer, message));
    return check && (bytes => sayRetry(() => check(bytes)));
  };
  return { effectPass, runInEffectPass, pass, released, takeRefusal, reportRefusal, admitLocal, sessionCheck, admitWrite: network.assertWrite };
}

// Each wrapper `guardedCrypto` made, mapped to the SDK crypto it wraps.
const guardedInner = new WeakMap();

// The SDK's crypto, except that a transaction signature made inside `sign` runs through the effect gate, its content check first (and the
// keystore's approved-content check after it); outside `sign` (RPC authentication) every call passes the host's local admission only.
function guardedCrypto(inner, signScope, gate, approvedContent = (_content, debit) => debit, keyCallStarts = () => {}, refuseForm = refuseContent) {
  const sign = (algorithm, message) => {
    const scope = signScope.getStore();
    if (!scope || scope.sessionCheck) {
      gate.admitWrite();
      gate.admitLocal();
      (scope?.sessionCheck ?? gate.sessionCheck(message))?.(message);
      return inner.sign(algorithm, message);
    }
    const { signing, transaction: { content } } = scope;
    // Both read the transaction again in the gate's synchronous run: the pass's checks get its numbers, then its whole content is compared with the message.
    // `keyUnused()` answers true only once this signature was refused without its key call; while it runs, or after the call, false.
    let called = false, refused = false;
    const keyUnused = () => refused && !called;
    const askedTransaction = () => ({ nonce: scope.transaction.content?.nonce, referenceBlock: scope.transaction.content?.reference_block, keyUnused });
    const approved = head => { const { transaction } = scope, debit = approvedContent(transaction.content, checkFinalContent(scope, message, refuseForm)); return signing ? signing.checkContent(transaction.content, debit, head, { hash: transaction.hash, message }) : debit; };
    const checkContent = head => { try { return approved(head); } catch (cause) { throw cause instanceof EmbeddedWalletError ? cause : refuseContent(cause); } };
    return gate.pass({ phase: 'sign', askedTransaction, checkContent, signing, content }, () => { signing?.keyCallStarts(); keyCallStarts(scope.transaction.content); called = true; return inner.sign(algorithm, message); })
      .catch(error => { refused = true; throw error; });
  };
  const wrapper = new Proxy(inner, { get(target, key) {
    if (key === 'sign') return sign;
    const value = Reflect.get(target, key, target);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  guardedInner.set(wrapper, inner);
  return wrapper;
}

// Refuses `node_wallet_sdk_unguarded` unless `demos.crypto` is read through the class accessor and is a gate wrapper, so no signature
// skips the gate. With `allowNone`, no crypto at all (a disconnected instance) passes, and the SDK refuses the signature itself.
function assertCryptoGuarded(demos, allowNone = false) {
  const crypto = Object.hasOwn(demos, 'crypto') ? undefined : demos.crypto;
  if (crypto === undefined || !(guardedInner.has(crypto) || (allowNone && crypto === null))) {
    fail('node_wallet_sdk_unguarded', new Error('the SDK crypto is not behind the effect gate; nothing was signed'));
  }
}

// demosdk 4.0.35's constructor hides `crypto` as an own non-enumerable data property (hideSecretFields) and then assigns it, so the raw
// crypto shadows the class accessor. The value moves back behind the accessor, which keeps it off the instance's own keys; any other shape
// is refused by assertCryptoGuarded.
function routeCryptoThroughAccessor(demos) {
  const own = Object.getOwnPropertyDescriptor(demos, 'crypto');
  if (own && 'value' in own && own.configurable && delete demos.crypto) demos.crypto = own.value;
  assertCryptoGuarded(demos);
}

function nodeDemosClass(Demos, { transport, rpcUrl, stamps, attempts, gate, boundary, pinVersion, approvedContent, keyCallStarts, refuseForm, paidSigning }) {
  const signScope = new AsyncLocalStorage(), guards = new WeakMap(), domains = createObservedSignatureDomain();
  return class NodeDemos extends Demos {
    constructor() {
      super();
      routeCryptoThroughAccessor(this);
      this.storagePrograms.read = async () => fail('node_wallet_read_unsupported');
    }

    get crypto() { return guards.get(this) ?? null; }
    // A wrapper handed back (an SDK that hides the field after assigning it reads it through this getter) is unwrapped, so the gate runs once.
    set crypto(inner) { guards.set(this, inner && guardedCrypto(guardedInner.get(inner) ?? inner, signScope, gate, approvedContent, keyCallStarts, refuseForm)); }

    /** Signs like the SDK, but refuses before the inner signature unless `options.finalContent(content)` accepts the finalized content and the signed preimage
     *  matches `options.signatureDomain`, or without it the signature domain this instance last read from the node.
     *  `options.signing` gives one call its own height read, content check and key-call check, in place of the paid approval's; the payment
     *  evidence passes it. A write whose height was too old at the key call is signed once more from an untouched copy, for which the SDK
     *  reads the height again. */
    async sign(transaction, { finalContent, signatureDomain, signing = paidSigning, ...sdkOptions } = {}) {
      const signOnce = tx => signScope.run({ transaction: tx, finalContent, signing, signatureDomain: domains.resolve(this, signatureDomain) }, async () => { assertCryptoGuarded(this, true); return super.sign(tx, sdkOptions); });
      const untouched = signing && structuredClone(transaction);
      try { return await signOnce(transaction); } catch (error) { if (!signing?.maySignAgain(error)) throw error; }
      return signOnce(untouched);
    }

    // Only RPC authentication passes raw. General messages reject transaction hashes and sign through the effect boundary.
    async signMessage(message, options) {
      gate.admitWrite();
      if (options?.raw === true) return super.signMessage(message, options);
      if (hasTransactionHashShape(message)) {
        throw new EmbeddedWalletError('payload_mismatch', 'a general signing request may not sign a transaction hash; nothing was signed');
      }
      let answer;
      // One lane per signature: Ed25519 signs the same message to the same bytes, and the history keys a record by its lane and bytes.
      const operationId = `wallet-message:${randomUUID()}`;
      const operation = { operationId, lane: operationId, kind: 'signature', paidWrite: false, pinVersion };
      // A DACS proof is signed byte for byte. Set raw only inside the effect boundary,
      // never at the provider call site where it would take the RPC authentication path.
      await boundary.signerFor(operation, { sign: async () => {
        // Keep the unpaid call's check across the SDK's identity wait, even if a
        // handoff retires the route for subsequent, already paid requests.
        const sessionCheck = gate.sessionCheck(message);
        const sign = () => super.signMessage(message, isDacsProof(message) ? { ...options, raw: true } : options);
        answer = await (sessionCheck ? signScope.run({ sessionCheck }, sign) : sign());
        return answer.data;
      } }).sign(Buffer.from(message));
      return answer;
    }

    async connect(url) {
      if (url !== rpcUrl) fail('transport_mismatch');
      this.rpc_url = url;
    }

    // One call into the transport, never retried. An authenticated request is re-stamped from the
    // strictly increasing source and re-signed, so the SDK's wall-clock stamp never reaches the node.
    async _doPost(url, request, headers) {
      const attempt = { dispatched: false }; domains.before(this, request);
      try {
        if (url !== rpcUrl) fail('transport_mismatch');
        // Under a profile a node read is sent as its message and data alone, without the authentication headers.
        const read = activeRig() && request.method === 'nodeCall' && request.params?.length === 1 ? request.params[0] : null;
        const stamped = read ? {} : { ...headers };
        if (stamped.signature) {
          stamped.timestamp = String(stamps.next(stamped.identity));
          // `raw`: demosdk 4.0.18 refuses to sign a bare 64-hex hash without it; 4.0.16 ignores it.
          const authHash = createHash('sha256').update(`${stamped.identity}:${stamped.timestamp}`).digest('hex');
          stamped.signature = (await this.signMessage(authHash, { raw: true })).data;
        }
        const sent = read ? { method: 'nodeCall', params: [{ message: read.message, data: read.data }] } : request;
        const message = sent.method === 'nodeCall' && sent.params?.[0]?.message;
        let data;
        try { data = await attempts.run(attempt, () => transport.rpc(sent, stamped)); }
        finally {
          const value = data?.result === 200 ? data.response : null;
          // Check readability only. A different valid domain can fail the latch or approval without a failed read.
          if ((message === 'getNetworkInfo' && !readableSigningNetwork(value))
            || (message === 'getNetworkParameters' && !readableFees(value))
            || (['getAddressNonce', 'getLastBlockNumber'].includes(message) && (!Number.isSafeInteger(value) || value < 0))) noteSigningReadFailure();
        }
        // The SDK unwraps nodeCall replies to data.response, losing the status before the final height check.
        if (request.method === 'nodeCall' && request.params?.[0]?.message === 'getLastBlockNumber' && data?.result !== 200) fail(RPC_INVALID);
        return (domains.after(this, request, data), { data });
      } catch (cause) {
        throw new NodeRpcFailure(cause, attempt.dispatched ? STAGE_DISPATCHED_NO_ACK : STAGE_NOT_DISPATCHED);
      }
    }

    // getLastBlockNumber turns a failed nodeCall into text. Preserve the transport cause and stage first.
    async nodeCall(message, args) {
      const answer = await super.nodeCall(message, args);
      if (message === 'getLastBlockNumber' && answer?.response instanceof NodeRpcFailure) throw answer.response;
      return answer;
    }

    // The SDK's `call` returns a post failure as {result: 500, response: error}; confirm rethrows it.
    async confirm(tx) {
      const answer = await this.call('execute', '', tx, 'confirmTx');
      if (answer?.response instanceof NodeRpcFailure) throw answer.response;
      if (answer?.result !== 200 || typeof answer.response?.data?.valid !== 'boolean') fail(RPC_INVALID);
      if (!answer.response.data.valid) throw new Error('[Confirm] Transaction is not valid');
      return answer;
    }

    // As the SDK: a failed post comes back as the result-500 object carrying the failure.
    async broadcast(validity) {
      if (validity?.response?.data?.valid !== true) throw new Error('[Broadcast] Transaction is not valid');
      const answer = await this.call('execute', '', validity, 'broadcastTx');
      try { return { ...answer, response: JSON.parse(answer.response) }; } catch { return answer; }
    }
  };
}

function decodeMnemonic(keyBytes) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(keyBytes); } catch (cause) { return fail('invalid_mnemonic', cause); }
}

// Binding reads for the SDK session go to the transport in process; a refusal keeps its code and the original error as `cause`.
function createBindingRelay(transport) {
  return async (body, headers) => {
    try { return new Response(JSON.stringify(await transport.walletBinding(body, headers))); }
    catch (error) { return Object.assign(new Response(JSON.stringify({ error: error.code ?? 'network_binding_unavailable' }), { status: 409 }), { cause: error }); }
  };
}

/**
 * Creates the Node wallet, walletFactory, transport, effect boundary, effect pass and withheld reopen methods.
 * A buyer can sign without a pass except in the keystore composition. A view can select its own anchor journal.
 * The gate checks the transaction hash, signed content and signature domain at the key. General signing refuses
 * transaction hashes. `internalCauseOf` returns the original failure behind a wallet answer, when available.
 * Requires admission, owner, journal, key, approve, stopped and feeCeilingOs. A payment to the retained Agreement payee
 * also requires a synchronous purchases.findByJobId(jobId). For an issued native payment, compose createProtocolPurchases
 * with live ops and coordinates on this journal or another open handle of the same file in this process.
 * The caller owns the owner and journal.
 * The key buffer is cleared on every outcome. `close()` locks the wallet and closes its transport.
 */
export function createNodeWalletSession(options = {}) {
  return buildNodeComposition(options, false);
}

// Allow identity setup to prime the reviewed loader without opening a session or exposing a signer.
Object.defineProperty(createNodeWalletSession, 'prepareSdk', {
  value: async () => { await loadNodeDemos(); },
});

/** A Listing CREATE is the seller's own public offer; the confirmed-write policy decides only its other writes. */
function isListingCreate({ content }) {
  const write = content.data?.[1];
  return content.type === 'storageProgram' && write?.operation === 'CREATE_STORAGE_PROGRAM' && write.metadata?.artifactKind === 'Listing';
}

// The transport's confirmed-write callback: a confirmation by another sender, or a Listing CREATE, passes without the policy; every other one calls it once,
// and `false` or a throw refuses `approval_required` (the transport broadcasts nothing then).
function routeConfirmedWrite(approveConfirmedWrite, ownAddress) {
  return async answer => {
    const transaction = answer.response.data.transaction;
    if (transaction.content.from !== ownAddress() || isListingCreate(transaction)) return true;
    try { return await approveConfirmedWrite(answer); }
    catch (cause) { return fail('approval_required', cause); }
  };
}

/**
 * Returns a Promise for `{wallet, walletFactory, transport, observer, paymentEvidenceAdapter, internalCauseOf, effectPass, runInEffectPass, effectBoundary, withheldReopen, close}`: the session
 * of `createNodeWalletSession` over a seller transport.
 * `transport` is the registered held facade of `createHeldTransportFacade`; `observer` is `createNodeObserver({owner, clock, reviewedNodeReplies: true})` over the same owner, with no fence.
 * The facade has `withWalletNonceLock(scope, work)`, the wallet's native lane held around `work` (see the README's "Wallet nonce lane").
 * `paymentEvidenceAdapter` is `{approveAhead, approveSendAhead, signCreate, broadcast, readAccountNonce, readTransactionState}`: the first four are active members
 * under the hold. `approveAhead` and `approveSendAhead` run outside every effect pass and take the approval of one CREATE, or of its stored bytes' send, as a hold;
 * they need `stopped()` to answer a boolean synchronously. `signCreate` and `broadcast` run in the caller's effect pass, with or without a hold (`signCreate` signs one
 * payment-evidence storage CREATE on the signer reservation and sends nothing; `broadcast` confirms and dispatches the stored bytes), and the two reads are passive
 * (see `node-payment-evidence-adapter.mjs`).
 * Options are those of `createNodeWalletSession` plus `publications: {settlementPublication, deliveryPublication, demoArtifactPublication}`, the required
 * `approveConfirmedWrite`, a function or an explicit `null` (manual mode, no callback installed), and the optional `qualify({phase, signal})` the effect gate awaits
 * first. A confirmation by another sender, or of a Listing CREATE, is answered `true` without calling the policy; every other seller confirmation calls it once,
 * and `false` or a throw (kept as `cause`) refuses `approval_required`. Every signature and execute transmission needs a current effect pass (`effect_pass_required`).
 * The optional `assertLocalEffectAdmission()` is the seller host's synchronous local admission, which throws to refuse: the effect boundary
 * and the effect gate call it last before each signer and transport call, and each other request and raw signature calls it first. The gate
 * re-wraps its error with the same code and the original as `cause`; nothing marks a refused request dispatched.
 * Also requires `stateOwnership` `{directory, held()}`, the host's proof that it holds the state lock for the directory containing `journal`. Before it
 * returns, the composition removes the lock rows of dead holders from `journal` and retires every signer reservation that has no signed bytes. It also requires
 * `paymentEvidenceApproval` `{prepare, open, reopen, confirm, settle}`, the kit's approval ledger for payment-evidence CREATEs; `open` and `settle` serve the
 * signer reservation. A hold from `approveAhead` or `approveSendAhead` also needs the ledger's synchronous `revocationGeneration()`; construction requires only the
 * five members.
 * Rejects as `createNodeWalletSession` does, with TypeError(approveConfirmedWrite) for any other policy value, OperationError(invalid_params) for a `qualify`
 * that is not a function, the transport's own refusal of the publications, `state_ownership_required` (cause kept when the proof itself failed) without a
 * valid proof, and `invalid_params` when a ledger member is not a function.
 */
export function createNodeSellerComposition(options = {}) {
  return buildNodeComposition(options, true);
}

/**
 * Builds the buyer's Node wallet from the owner, authority reader inputs, journal and session options.
 * Resolves to the session with its TP-1 binding and effect boundary. A failed stage leaves no composition.
 * The caller owns the transport and journal. The key buffer is cleared on every outcome.
 */
export function composeNodeWalletSession(options) {
  return composeStages(options, false);
}

// The buyer composition the keystore entry binds: composeNodeWalletSession's, with the effect gate's no-pass refusal on (a plain pass is enough).
const composeBuyerWithRequiredPass = options => composeStages(options, true);

/**
 * Opens the composition of `composeNodeWalletSession` with `keystorePath`, `passphrase` and `expectedAddress` instead of `key`.
 * The opener checks options, runtime and the synchronous stop before reading the keystore and closes a mismatched account.
 * With `deliverySource`, the shared delivery transport uses the admitted source policies and returns `deliveryAuthority`.
 * Every transaction signature and execute body needs a pass. A paid write needs its own view's one-use permit from
 * `preparePaidWrite` and `authorizePaidWrite`. Before signing, the buyer checks its stop and the saved status and deadlines of any matching purchase synchronously.
 */
export const openKeystoreWalletSession = createKeystoreWalletOpener({
  compose: composeBuyerWithRequiredPass,
  beforeRead: ({ owner, identityRecord }) => activeRig() && owner.checkRoute({ chainIdentity: identityRecord?.chainIdentity ?? networkIdentityRecord().chainIdentity }),
});

async function composeStages({ owner, journal, key, identityRecord, listings, purchases, participantImplementations, ...session } = {}, requirePass) {
  let walletClaim;
  try {
    const authority = createNodeAuthorityCapability({ owner, claim: () => walletClaim ?? fail('session_not_finalized') });
    const readAuthority = createAuthorityReader({ authority, identityRecord, claim: authority.claim, listings, purchases, participantImplementations });
    if (!activeRig() && new URL(owner.currentLocal().endpoint).protocol !== 'https:') fail('transport_mismatch'); // a plain-http reply carries no authentication
    const binding = await bindTp1Profile({ record: identityRecord, local: owner.currentLocal(), readAuthority });
    const composition = await buildNodeComposition({ ...session, owner, journal, key, purchases, admission: { binding, currentLocal: owner.currentLocal } }, false, requirePass);
    try { walletClaim = claimForAddress(composition.wallet.getPublicAccount().address); }
    catch (error) { await composition.close(); throw error; }
    registerWalletBinding(binding, journal, walletClaim);
    return Object.freeze({ ...composition, binding });
  } finally {
    if (key instanceof Uint8Array) key.fill(0);
  }
}

// `requirePass` is set only by the keystore entry's composition; no option reaches it.
async function buildNodeComposition(options, seller, requirePass = false) {
  const key = options?.key, network = rememberNetwork();
  let keyCopy, transport, session, sellerAddress, evidenceDemos, paidApproval, paymentEvidenceAdapter = null;
  try {
    const { owner, journal, approve, approveConfirmedWrite, publications, qualify, readQualifiedBuild, stateOwnership, paymentEvidenceApproval, stopped, feeCeilingOs, clock = { now: () => Date.now() },
      assertLocalEffectAdmission = () => {} } = checkConstruction(options).options;
    const admission = { ...options.admission };
    if (seller && approveConfirmedWrite !== null && typeof approveConfirmedWrite !== 'function') throw new TypeError('approveConfirmedWrite must be a function or an explicit null');
    if (!(key instanceof Uint8Array)) fail('invalid_mnemonic');
    const expected = readExpectedPins(admission.binding, owner);
    if (!seller) await owner.checkRoute({ chainIdentity: expected.chainIdentity });
    keyCopy = Uint8Array.from(key);
    if ((qualify !== undefined && (!seller || typeof qualify !== 'function')) || (readQualifiedBuild !== undefined && (!seller || typeof readQualifiedBuild !== 'function'))) fail('invalid_params');
    if (seller && typeof stateOwnership?.held !== 'function') fail('state_ownership_required');
    if (seller && !PAYMENT_EVIDENCE_APPROVAL_MEMBERS.every(name => typeof paymentEvidenceApproval?.[name] === 'function')) fail('invalid_params');
    const { Demos, validateMnemonic } = await loadNodeDemos();
    if (!activeRig() && new URL(expected.endpoint).protocol !== 'https:') fail('transport_mismatch');
    const effectBoundary = finalizeEffectBoundary({ owner, journal, admission, stopped, feeCeilingOs, assertLocalEffectAdmission });
    const attempts = new AsyncLocalStorage(), selectedJournal = new AsyncLocalStorage();
    const gate = createEffectGate({ owner, expectedLocal: admission.binding.local, clock, qualify, passRequired: seller || requirePass, jobContextRequired: seller,
      paymentSource: { journal, pins: expected }, buyer: seller ? null : { binding: admission.binding, purchases: options.purchases, journal, pins: expected, stopped, requirePass }, admitLocal: assertLocalEffectAdmission });
    // A confirmTx or broadcastTx body is gated and the real fetch runs synchronously after the gate. A refused body is not dispatched, although
    // this attempt's earlier reads (the nonce check) were; an effect body this attempt already sent stays dispatched.
    // A caller's `finalCheck` runs in the gate's last synchronous run for that body, right before the real fetch. Every other request
    // passes the host's local admission before it is marked dispatched.
    const fetchImpl = (input, init, { finalCheck } = {}) => {
      const attempt = attempts.getStore(), stage = executeStageOf(init?.body);
      const send = () => { if (attempt) attempt.dispatched = true; return owner.fetchImpl(input, init); };
      if (!stage) { assertLocalEffectAdmission(); return send(); }
      if (attempt) attempt.dispatched = attempt.effectSent === true;
      const checks = finalCheck ? { checkContent: () => { finalCheck(); } } : {};
      return gate.pass({ phase: stage, signal: init.signal, ...checks }, () => { if (attempt) attempt.effectSent = true; return send(); });
    };
    const stamps = createRpcStampSource(clock);
    const reopenGrants = createReopenGrants();
    const checkBuyerRecord = requirePass && !seller ? content => matchesBuyerRecord(selectedJournal.getStore(), content) : undefined;
    const transportOptions = { checkBuyerRecord, expected, transportOwner: owner, journal, fetchImpl, boundary: effectBoundary, beforeTransmit: gate.released, now: () => clock.now(), stamps, reopenGrants: { consume: reopenGrants.consume },
      ...approvedSourcePolicy(), authorityBinding: admission.binding };
    let deliveryAuthority;
    if (requirePass && options.deliverySource !== undefined) {
      const { settlementPublication, deliveryPublication, ...source } = options.deliverySource;
      if (canonicalize(source) !== canonicalize(approvedSourcePolicy())) fail('transport_mismatch');
      deliveryAuthority = await admitTp1Authority(admission);
      transport = createDevnetDeliveryTransport({ ...transportOptions, settlementPublication: { ...settlementPublication, authority: deliveryAuthority },
        deliveryPublication: { ...deliveryPublication, authority: deliveryAuthority } });
    } else if (seller) {
      transport = createDevnetDemoTransport({ ...transportOptions, settlementPublication: publications?.settlementPublication, deliveryPublication: publications?.deliveryPublication,
        demoArtifactPublication: publications?.demoArtifactPublication, readReservedWrite: reserved => paymentEvidenceAdapter.readTransactionState(reserved),
        ...(approveConfirmedWrite === null ? {} : { approveConfirmedWrite: routeConfirmedWrite(approveConfirmedWrite, () => sellerAddress) }) });
    } else { transport = createDevnetAgreementTransport(transportOptions); }
    const transactionTransport = activeRig()
      ? await createRigAgreementWalletTransport(transport.profile(NODE_WALLET_RELAY_ORIGIN), { relayOrigin: NODE_WALLET_RELAY_ORIGIN })
      : createDevnetAgreementWalletTransport(transport.profile(NODE_WALLET_RELAY_ORIGIN), { relayOrigin: NODE_WALLET_RELAY_ORIGIN });
    const selected = () => selectedJournal.getStore() ?? journal;
    const anchorJournal = { get: key => selected().get(key), withWalletLock: (key, work) => selected().withWalletLock(key, work),
      put: (key, row) => withOpenCreate(keyCallLane.store(selected(), journal), transport.pins, row?.signedTransaction, () => selected().put(key, row)) };
    // The keystore's paid writes are checked against the host's one-use approval at the wallet's approval step and before the inner signature.
    const requestLimit = createRequestFeeLimit({ EmbeddedWalletError, transport });
    // `paidApproval` is made after the class that asks it, so each member looks it up when it is called.
    const paidSigning = requirePass ? Object.freeze(Object.fromEntries(['readHead', 'checkContent', 'saveKeyCall', 'withKeyCall', 'keyCallStarts', 'abandon', 'maySignAgain'].map(name => [name, (...args) => paidApproval.paidSigning[name](...args)]))) : null;
    const paidChecks = requirePass ? { paidApprovalCheck: (callback, networkInfo) => paidApproval.approvalCheck(callback, networkInfo), keyCallStarts: content => paidApproval.keyCallStarts(content), refuseForm: cause => paidApproval.refuseForm(cause) } : { approvedContent: requestLimit.signedContentCheck };
    const NodeDemos = nodeDemosClass(Demos, { transport, rpcUrl: transactionTransport.rpcUrl, stamps, attempts, gate, boundary: effectBoundary, pinVersion: expected.pinVersion, approvedContent: paidChecks.approvedContent, keyCallStarts: paidChecks.keyCallStarts, refuseForm: paidChecks.refuseForm, paidSigning });
    session = createSdkWalletSession({ checkBuyerRecord, DemosCtor: NodeDemos, approve, isDacsProof, paidApprovalCheck: paidChecks.paidApprovalCheck, transactionTransport,
      validateMnemonic, anchorJournal, relayOrigin: NODE_WALLET_RELAY_ORIGIN, bindingRelay: createBindingRelay(transport), stamp: identity => stamps.next(identity), recordCause });
    const mnemonic = decodeMnemonic(keyCopy);
    await session.importMnemonic(mnemonic);
    // Routing identity outlives signing custody, which passive wallet.lock() clears.
    const walletAddress = session.getPublicAccount().address;
    if (seller) sellerAddress = walletAddress;
    paidApproval = requirePass ? createPaidApproval({ session, gate, transport, transactionTransport, relayOrigin: NODE_WALLET_RELAY_ORIGIN, feeCeilingOs, clock, journal: anchorJournal, projectPaidWrite, EmbeddedWalletError }) : null;
    const walletFactory = ({ anchorJournal: selected = journal } = {}) => admitPublicFactory(() => {
      // A failed answer's original error goes to the current pass's request-refusal callback, which is awaited before the answer is returned.
      const send = async request => {
        network.assertSame();
        const answer = await duringPayment(transport, options.purchases, request, () => selectedJournal.run(selected, () => session.request(request)), recordCause, requirePass ? gate.takeRefusal : undefined);
        return gate.reportRefusal(answer);
      };
      const passive = Object.fromEntries(PASSIVE_METHODS.map(name => [name, (...args) => session[name](...args)]));
      if (checkBuyerRecord) passive.getWriteProfile = () => {
        const profile = session.getWriteProfile();
        return hasBuyerRecord(selected) ? { ...profile, transactionKinds: [...profile.transactionKinds, BUYER_RECORD_KIND] } : profile;
      };
      return { ...(paidApproval ? paidApproval.viewFor(selected, send) : requestLimit.viewFor(send, selected, walletAddress)), ...passive };
    }, { passive: PASSIVE_METHODS, purchase: true })({ admission });
    const reservations = seller ? createSignerReservations({ journal, pins: expected, openApproval: requestText => paymentEvidenceApproval.open(requestText),
      settleApproval: (ledgerId, outcome, reason, requestText) => paymentEvidenceApproval.settle({ ledgerId, requestText }, outcome, reason) }) : null;
    await reservations?.recover({ stateOwnership });
    const observer = seller ? createNodeObserver({ owner, clock, reviewedNodeReplies: true }) : null;
    // The adapter signs with its own Demos instance over the same phrase, and refuses once the session is locked.
    if (seller) {
      evidenceDemos = new NodeDemos();
      await evidenceDemos.connectWallet(normalizeMnemonic(mnemonic), { algorithm: 'ed25519' });
    }
    paymentEvidenceAdapter = seller ? createHeldAdapter(admission, createPaymentEvidenceCreateAdapter({ reservations, approval: paymentEvidenceApproval,
      demos: evidenceDemos, observer, journal, pins: expected, transportBinding: transport.transportBinding, clock, rpcUrl: transactionTransport.rpcUrl, isWalletLocked: () => session.isLocked(),
      owner, fetchImpl, stamps, stopped, recordCause, readQualifiedBuild, readHead: () => readSigningHead(transport), approvalTimer: () => startApprovalTimer(clock) }, transport)) : null;
    const wallet = walletFactory();
    network.assertSame();
    const composition = Object.freeze({ wallet, walletFactory, ...(paidApproval ? { preparePaidWrite: (...args) => wallet.preparePaidWrite(...args), authorizePaidWrite: (...args) => wallet.authorizePaidWrite(...args) } : {}), internalCauseOf, effectPass: gate.effectPass, runInEffectPass: gate.runInEffectPass, effectBoundary,
      transport: createHeldTransportFacade({ admission, transport }), ...(deliveryAuthority ? { deliveryAuthority } : {}),
      ...(seller ? { observer, paymentEvidenceAdapter } : {}),
      withheldReopen: Object.freeze({ register: scope => reopenGrants.register(scope), ...(seller ? { registerListingSignedHeld: scope => reopenGrants.registerListingSignedHeld(scope) } : {}),
        reopen: request => transport.reopenWithheldBroadcast(request), eligibility: scope => transport.reopenEligibility(scope) }),
      async close() { session.lock(); evidenceDemos?.disconnect(); await transport.close(); } });
    if (seller) sellerReservations.set(composition, reservations);
    return composition;
  } catch (error) {
    try { session?.lock(); evidenceDemos?.disconnect(); await transport?.close(); } catch { /* the construction error is the one to report */ }
    throw error;
  } finally {
    keyCopy?.fill(0);
    if (key instanceof Uint8Array) key.fill(0);
  }
}
