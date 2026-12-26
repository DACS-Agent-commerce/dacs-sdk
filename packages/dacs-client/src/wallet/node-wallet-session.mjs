// The client's Node wallet session, held while purchase actions are held: the reviewed SDK wallet session on Node demosdk,
// whose only route to the node is the client's native transport in the same process (no socket of its own, no SDK retry, one
// RPC-authentication stamp source). Every `wallet.request` passes the admission wrapper, which refuses it while purchase actions are held.
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { canonicalize } from '@kynesyslabs/dacs';
import { assertTp1Binding, bindTp1Profile } from '@kynesyslabs/dacs/wire';
import { activeRig, rememberNetwork, selectedNodeEndpoint, selectedRig, trackNetworkWrite } from '../util/network-selection.mjs';
import { isTp1AuthorityLabel } from '../dacs/tp1-authority-label.mjs';
import { assertPurchaseActionsAdmitted } from '../dacs/action-admission.mjs';
import { authorityLabel, isTp1AuthorityToken, registerTp1Token, tp1AdmissionOf } from '../dacs/tp1-authority-token.mjs';
import { AUTHORITY_READ_DEADLINE_MS, POSITIVE_OS_AMOUNT, admitPublicFactory, notAdmittedError, purchaseActionsAdmitted } from '../public-admission.mjs';
import { claimForAddress } from '../signatures.mjs';
import { observeWithDeadline, OutboundError, settleOnAbort } from '../util/http.mjs';
import { NODE_WALLET_NETWORK, approvedSourcePolicy, checkConstruction, fail, readExpectedPins } from './approved-record-pins.mjs';
import { claimAnsweredDuring, createAuthorityReader } from './authority-reader.mjs';
import { registerWalletBinding, tieWalletBinding } from './journal-identity.mjs';
import { createDevnetAgreementTransport, createDevnetDeliveryTransport, createDevnetDemoTransport } from './devnet-native-transport.mjs';
import { createHeldTransportFacade } from './held-transport-facade.mjs';
import { markNotSent } from './not-sent-refusal.mjs';
import { finalizeEffectBoundary } from './shared-wallet-effect-boundary.mjs';
import { createReopenGrants } from './withheld-reopen-grants.mjs';
import { createNodeAuthorityCapability } from './node-authority-capability.mjs';
import { createObservedSignatureDomain, hasTransactionHashShape, isDacsProof, namesTransactionHash, signsTransactionHash } from './node-signing-inputs.mjs';
import { loadNodeDemos } from './node-demos-loading.mjs';
import { createNodeObserver, withinAuthorityDeadline } from './node-observer.mjs';
import { createPaymentEvidenceCreateAdapter } from './node-payment-evidence-adapter.mjs';
import { assertCurrentAuthorization, isPassContext, passContext, runInPassContext } from './pass-context.mjs';
import { createSignerReservations } from './signer-reservation.mjs';
import { createKeystoreWalletOpener } from './keystore-wallet-opener.mjs';
import { createPaidApproval, createRequestFeeLimit, readSigningHead, startApprovalTimer } from './paid-approval.mjs';
import { confirmationTransaction as projectConfirmationTransaction } from './payload-helpers.mjs';
import { createDevnetAgreementWalletTransport, createRigAgreementWalletTransport, createSdkWalletSession, EmbeddedWalletError, normalizeMnemonic, projectPaidWrite } from '../public/portal/embedded-wallet/sdk-provider.mjs';

// A comparison value inside the descriptor only: `_doPost` checks the URL it is given equals the
// descriptor's `rpcUrl` and never fetches it, and `bindingRelay` replaces the binding fetches.
const NODE_WALLET_RELAY_ORIGIN = 'https://node-wallet.invalid';
const TRANSPORT_AUTHORITY = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/, BUYER_CLAIM = /^did:demos:agent:[0-9a-f]{64}$/;
const PASSIVE_METHODS = ['getPublicAccount', 'getWriteProfile', 'isLocked', 'lock'];
const PAYMENT_EVIDENCE_APPROVAL_MEMBERS = ['prepare', 'open', 'reopen', 'confirm', 'settle'];
const RPC_FAILED = 'node_wallet_rpc_failed';
const RPC_INVALID = 'node_wallet_rpc_invalid';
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
 * Returns `{next(identity)}`: a stamp source whose stamps for one identity are strictly increasing
 * milliseconds, also when the clock repeats a millisecond or steps backward. `next` throws
 * OperationError(invalid_clock) when the clock gives a value that is not a positive safe integer.
 */
export function createRpcStampSource(clock) {
  const last = new Map();
  return Object.freeze({ next(identity) {
    const at = clock.now(), stamp = Math.max(at, (last.get(identity) ?? 0) + 1);
    if (!Number.isSafeInteger(at) || at < 1 || !Number.isSafeInteger(stamp)) fail('invalid_clock');
    last.set(identity, stamp);
    return stamp;
  } });
}

function readCanonicalRoot(endpoint, chainIdentity) {
  const root = selectedNodeEndpoint(endpoint, { chainIdentity });
  if (root === null) fail('transport_mismatch');
  return new URL(root);
}

/**
 * Returns the owner of the one connection to `endpoint`: `{local, currentLocal(), getContext(), acquireConnectionFence(claim), fetchImpl, close()}`.
 * Fences are granted one at a time in request order; `release` frees a fence once. Inside `runInEffectPass`, an acquisition shares the pass's own fence
 * and is granted at once; its `release` frees nothing. `fetchImpl` reaches only the endpoint origin and refuses redirects.
 * `chainIdentity` is the chain identity the caller pins for this connection, if any. Throws OperationError(transport_mismatch) for an endpoint
 * `canonicalNodeEndpoint` refuses under it (a canonical root over https, or over plain http only when it is the approved TP-1 chain identity)
 * or an authority that is not a plain token. An owner over plain http serves reads only (the observer and the authority capability):
 * the sessions below refuse it with transport_mismatch before any key or signature. `endpoint` must be one node: several nodes behind one
 * address can be at different blocks, and a payer nonce read from one that is behind can end a failed payment whose nonce was used. After `close()`,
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
  const owner = Object.freeze({ local, currentLocal, getContext: () => { currentLocal(); return context; }, acquireConnectionFence,
    fetchImpl(input, init) {
      currentLocal();
      if (new URL(input).origin !== url.origin) fail('transport_mismatch');
      return fetchImpl(input, { ...init, redirect: 'error' });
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
 * Resolves a frozen `{observer, source, currentLocal}` for a read-only qualification read over `owner`, an open owner from
 * `createNodeTransportOwner`, once `admitTp1Authority` admits `binding` on its connection. `observer` is
 * `createNodeObserver({owner, clock, reviewedNodeReplies: true})`, which reads the node's replies under the same Node2 policy as the binding,
 * `currentLocal` is `owner.currentLocal`, and `source` is a frozen declaration of the three publications, each `{authority}` with the
 * admitted token's TP-1 label, registered for `isQualificationObserverSource`. The token goes to no effect capability, and nothing here loads
 * a key, opens a wallet or journal, takes a lock or sends a write, so it works while purchase actions are held. Rejects transport_mismatch
 * for any other owner, transport_closed, and admitTp1Authority's refusals (tp1_binding_required, the wire's binding codes,
 * tp1_local_binding_changed, tp1_authority_timeout with cause); a refused construction registers nothing.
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

// A transport failure seen by the SDK: a closed public message, the transport's own error as `cause`,
// and whether the request reached the network (`stage`).
class NodeRpcFailure extends Error {
  constructor(cause, stage) {
    super(RPC_FAILED, { cause });
    this.code = RPC_FAILED; this.stage = stage;
  }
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
const gateRefusal = error => (error instanceof EmbeddedWalletError ? error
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
 * The composition's one effect gate: `{effectPass, runInEffectPass, pass, currentPassRequestRefusal}`. A pass may carry `onRequestRefusal(error)`, which the
 * wallet's `request` awaits with the original error of a failed answer made in that pass, before it returns that answer; `currentPassRequestRefusal()` reads it
 * for the current pass. `pass({phase, signal, checkContent}, inner)` finds the current pass and, after
 * SDK preparation, awaits `qualify`, the pass's refreshAuthority, at the signature of a paid write or a payment evidence its height read (`signing`), and finalStop on the pass's remaining deadline. Then, in the same synchronous run, it
 * checks the hold, the connection, the lease, the pass's synchronous checks and (when given) the final content against the fee ceiling, and invokes
 * `inner()`. A synchronous check takes `{phase}`, and at the signature also the `nonce` and `referenceBlock` of the transaction the key is asked for (`askedTransaction`, read in this same run, in which `checkContent` then compares the whole content with the message). Any refusal throws before `inner`; the host's local admission refusal alone is marked not sent (markNotSent), so the boundary and
 * the transport record that stage withheld, and every other refusal keeps the unknown record. With no pass the awaits are skipped, and `passRequired` (the seller's composition and the keystore
 * entry's) refuses that case `effect_pass_required`.
 * A pass may carry a `context` made by `passContext`: `runInEffectPass` runs its work in that context, which is where the native transport reads the
 * job class and the pass's current-authorization check, and the gate's synchronous run asks the same check last. With `jobContextRequired` (the seller's
 * composition only) a pass needs a job context; otherwise a pass with no context runs as a plain pass. Any other context, and one `passContext` did not make,
 * is refused `effect_pass_invalid`. `admitLocal()`, the seller host's local admission, runs last in the synchronous run, before `inner()`.
 */
function createEffectGate({ owner, expectedLocal, clock, qualify, passRequired, jobContextRequired, admitLocal }) {
  const scope = new AsyncLocalStorage(), passes = new WeakMap(), network = rememberNetwork(), rigSelection = selectedRig();
  const liveFence = fence => { try { return liveLeases.has(fence) && fence.context === owner.getContext(); } catch { return false; } };
  const effectPass = options => {
    const { fence, deadline, refreshAuthority, finalStop, synchronousChecks, feeCeilingOs, context = passContext(), onRequestRefusal = null } = options ?? {};
    // Array.from turns a hole into undefined, which the function check below refuses.
    const checks = Array.isArray(synchronousChecks) ? Array.from(synchronousChecks) : [undefined];
    const remainingMs = typeof deadline === 'number' ? deadline - clock.now() : NaN;
    if (!liveFence(fence) || ![refreshAuthority, finalStop, ...checks].every(step => typeof step === 'function')
      || !(remainingMs > 0 && remainingMs <= AUTHORITY_READ_DEADLINE_MS) || typeof feeCeilingOs !== 'string' || !POSITIVE_OS_AMOUNT.test(feeCeilingOs)
      || !isPassContext(context) || (jobContextRequired && context.operationClass === null) || (onRequestRefusal !== null && typeof onRequestRefusal !== 'function')) fail('effect_pass_invalid');
    const handle = Object.freeze({});
    passes.set(handle, Object.freeze({ fence, deadline, refreshAuthority, finalStop, synchronousChecks: Object.freeze(checks), feeCeilingOs, context, onRequestRefusal }));
    return handle;
  };
  // The current pass's request-refusal callback, or null: outside a pass, for a pass without one, and for a pass that is not
  // registered here or whose fence is no longer live (that request was already refused, and its answer is returned unchanged).
  const currentPassRequestRefusal = () => {
    const current = passes.get(scope.getStore());
    return current && liveFence(current.fence) ? current.onRequestRefusal : null;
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
  async function awaitSteps(pass, { phase, signal, signing }) {
    const run = (step, timeoutCode) => awaitStep(step, { deadline: pass.deadline, phase, signal, timeoutCode });
    const generation = qualify ? await run(qualify, 'deployment_unqualified') : undefined;
    await run(pass.refreshAuthority, 'tp1_authority_timeout');
    const head = signing && await run(() => signing.readHead(), 'upstream_unavailable');
    await run(pass.finalStop, 'stop_check_timeout');
    return { generation, head };
  }
  function admitSynchronously(pass, { generation, head }, { phase, askedTransaction, checkContent }) {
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
    // Only the host's own refusal is marked not sent; every other gate refusal keeps the record it had without the host.
    try { admitLocal(); } catch (error) { throw markNotSent(error); }
  }
  async function pass(request, inner) {
    try {
      const handle = scope.getStore(), current = passes.get(handle);
      if (handle === undefined && passRequired) throw refuseGate('effect_pass_required', 'an effect pass is required; nothing was signed or sent');
      if (handle !== undefined && !(current && liveFence(current.fence))) throw refuseGate('effect_pass_invalid', 'the effect pass is not registered to this composition or its fence is no longer live');
      const observed = current ? await awaitSteps(current, request) : {};
      admitSynchronously(current, observed, request);
      const { signing, content } = request;
      if (signing?.saveKeyCall && content.type === 'storageProgram') {
        // The write is an await, so every synchronous check runs again after it, now with the pass's deadline.
        try {
          await signing.saveKeyCall(content);
          if (current && clock.now() > current.deadline) throw refuseGate('stop_check_timeout', 'the effect pass deadline passed');
          admitSynchronously(current, observed, request);
        } catch (error) { await signing.abandon(content); throw error; }
      }
    } catch (error) { throw gateRefusal(error); }
    return trackNetworkWrite(network, rigSelection, () => inner());
  }
  return { effectPass, runInEffectPass, pass, currentPassRequestRefusal, admitLocal, admitWrite: network.assertWrite };
}

// Each wrapper `guardedCrypto` made, mapped to the SDK crypto it wraps.
const guardedInner = new WeakMap();

// The SDK's crypto, except that a transaction signature made inside `sign` runs through the effect gate, its content check first (and the
// keystore's approved-content check after it); outside `sign` (RPC authentication) every call passes the host's local admission only.
function guardedCrypto(inner, signScope, gate, approvedContent = (_content, debit) => debit, keyCallStarts = () => {}, refuseForm = refuseContent) {
  const sign = (algorithm, message) => {
    const scope = signScope.getStore();
    if (!scope) { gate.admitWrite(); gate.admitLocal(); return inner.sign(algorithm, message); }
    const { signing, transaction: { content } } = scope;
    // Both read the transaction again in the gate's synchronous run: the pass's checks get its numbers, then its whole content is compared with the message.
    const askedTransaction = () => ({ nonce: scope.transaction.content?.nonce, referenceBlock: scope.transaction.content?.reference_block });
    const approved = head => { const { transaction } = scope, debit = approvedContent(transaction.content, checkFinalContent(scope, message, refuseForm)); return signing ? signing.checkContent(transaction.content, debit, head, { hash: transaction.hash, message }) : debit; };
    const checkContent = head => { try { return approved(head); } catch (cause) { throw cause instanceof EmbeddedWalletError ? cause : refuseContent(cause); } };
    return gate.pass({ phase: 'sign', askedTransaction, checkContent, signing, content }, () => { signing?.keyCallStarts(); keyCallStarts(scope.transaction.content); return inner.sign(algorithm, message); });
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

    /**
     * Signs like the SDK. Only the session's own RPC authentication passes `raw`; a call without it is a general signing request, which
     * rejects `payload_mismatch` before any signature when the message has the shape of a transaction hash. A general signature is an
     * effect of its own (an identity presentation, a delegation, an Agreement or its anchor authorization): it is made and released
     * through the effect boundary, which records it and refuses without a signature when a stop, a re-hold or a reconnect came first.
     */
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
        answer = await super.signMessage(message, isDacsProof(message) ? { ...options, raw: true } : options);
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
        const data = await attempts.run(attempt, () => transport.rpc(sent, stamped));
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
 * Returns a Promise for `{wallet, walletFactory({anchorJournal}), internalCauseOf(envelope), effectPass(pass), runInEffectPass(handle, work), effectBoundary, transport, withheldReopen, close()}`.
 * `withheldReopen` is `{register(scope), reopen({capability, signRpc}), eligibility(scope)}`, plus `registerListingSignedHeld(scope)` on a seller composition only, for the trusted composition only: `register({operationId, lane, hash, operationClass, currentAuthorization})`
 * returns a one-use capability for the retained native transaction `hash` of that operation on wallet lane `lane` (`reopen_scope_invalid` for a malformed scope), and
 * `reopen` sends that transaction once, when its whole dispatch history shows no possible transmission (otherwise `outcome_unknown`; `reopen_capability_invalid` for an
 * unknown or used capability). `registerListingSignedHeld(scope)` returns the one capability whose `reopen` also sends a Listing CREATE the client held right after
 * its signature: only when its history is exactly that held pass and no row names it; the member exists on seller compositions only. A seller composition runs `reopen` inside its effect pass. `eligibility({operationId, lane, hash})` resolves the classification that
 * `reopen` reads first, a frozen `{status, message, cause?}` with status `never-transmitted`, `earlier-possible` or `unavailable` (`cause` keeps a history read error);
 * it never returns the transaction, writes nothing and takes no lock, and rejects as `reopen` does (`reopen_scope_invalid`, `pin_version_retired`).
 * `effectBoundary` is the client's effect boundary, built here from `stopped` and `feeCeilingOs` and held by the native transport; `transport` is the held facade of
 * `createHeldTransportFacade`.
 * `effectPass` and `runInEffectPass` are the effect gate's host contract (see `createEffectGate`); a buyer may sign and send without a pass, except in the
 * session `openKeystoreWalletSession` composes. `wallet.request` is wrapped by the admission wrapper and the four
 * passive methods keep their signatures. `walletFactory` is synchronous and returns another view of the same wallet that records anchors in the
 * selected caller-owned journal. `internalCauseOf` returns the error a failed request's envelope was closed over (its `cause` chain holds the original
 * failure, which the public envelope never carries), or undefined. Before the SDK's inner transaction signature the session checks that the signed message
 * is the transaction hash, that the hash is the SHA-256 of the content and that the finalized content is exactly the approved send; otherwise the request
 * fails `payload_mismatch` (with paid approvals, `paid_approval_mismatch` when only the signature form differs) and nothing is signed. A general `sign` request for a transaction-hash-shaped message (bare or signatureDomain-prefixed
 * SHA-256 hex) also fails `payload_mismatch`, because that signature would be a valid transaction signature. `close()` locks the wallet and closes its transport; the host closes its owner and journal.
 * Options: `{admission, owner, journal, key, approve, clock, stopped, feeCeilingOs}`; `stopped()` is the host's stop check and `feeCeilingOs` its fee ceiling
 * (a positive decimal OS amount), both required with no default; `key` is the UTF-8 mnemonic as a Uint8Array, and it and every copy of it are zero-filled
 * on every outcome. Rejects with TypeError(admission_required | admission_input_untrusted | a missing or malformed `stopped` or `feeCeilingOs`), OperationError(runtime_unsupported | invalid_mnemonic | invalid_params (any `qualify`) |
 * node_wallet_sdk_unreviewed | node_wallet_sdk_preloaded | node_wallet_sdk_unguarded (the SDK's crypto cannot be put behind the effect gate) | transport errors),
 * or the SDK session's own refusal.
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
 * Returns a Promise for the buyer's Node wallet composition: what `createNodeWalletSession` returns plus `binding` (the wire's
 * `Tp1Binding`) and `effectBoundary`. It is built in stages from an unopened `owner`: the authority capability, the production
 * authority reader (see `createAuthorityReader`), `await bindTp1Profile` (its first act is the reader's connection read), the effect
 * boundary over that binding, then the session itself. Nothing effect-capable exists before the last stage. Requires `identityRecord`,
 * `listings`, `purchases`, `participantImplementations`, `stopped`, `feeCeilingOs`, `journal`, `key` and the other options of
 * `createNodeWalletSession` except `admission`, which the composition makes. `stopped` and `feeCeilingOs` are taken at the last stage, after
 * the binding is read, and the session finalizes the boundary from them (see `createNodeWalletSession`). It always zero-fills `key`. Rejects
 * with the failing stage's own error (TypeError for a missing input, the wire's tp1_* refusal with the reader's cause, a transport error, or
 * the session's); a failed stage leaves no composition. The host's `owner` and `journal` stay open.
 */
export function composeNodeWalletSession(options) {
  return composeStages(options, false);
}

// The buyer composition the keystore entry binds: composeNodeWalletSession's, with the effect gate's no-pass refusal on (a plain pass is enough).
const composeBuyerWithRequiredPass = options => composeStages(options, true);

/**
 * Returns a Promise for the composition of `composeNodeWalletSession`, built from the recovery phrase in the plugin's version-1 keystore file
 * (`{version: 1, kdf: 'scrypt', kdfparams: {N, r: 8, p: 1, salt}, cipher: 'aes-256-gcm', iv, tag, ciphertext}`, base64 members, read only).
 * Options: `keystorePath` (absolute), `passphrase`, `expectedAddress` (the Demos address the host bound) and the options of
 * `composeNodeWalletSession` except `key`. Every transaction signature and every confirmTx and broadcastTx body of the session needs a
 * current effect pass (`effect_pass_required`); a plain `passContext()` pass is enough, and no option turns the rule off. Before the file is
 * opened it rejects TypeError naming a bad option (including `key`, `passRequired`, `jobContextRequired` and `requirePass`),
 * OperationError(runtime_unsupported) and the stop codes (writes_stopped | stop_check_failed | stop_check_invalid; `stopped()` must answer a boolean
 * synchronously); then OperationError(keystore_unreadable | keystore_unlock_failed | invalid_mnemonic), a composition stage's own error, or
 * keystore_address_mismatch after the composition is closed. It writes and caches nothing, and zero-fills every phrase copy it makes.
 * With `deliverySource`, the wallet and the buyer share a delivery transport. Supply the approved Node2 source options
 * and the settlementPublication and deliveryPublication policies without authority. The session admits its binding for
 * both policies and returns that token as `deliveryAuthority`. A different source policy or invalid declaration rejects.
 * The composition and each `walletFactory` view also have `preparePaidWrite(request, {feeCeilingOs})` and `authorizePaidWrite(prepared, approvedContent)`
 * of `createPaidApproval` (`paid-approval.mjs`): a `wallet.request` for `sendTransaction` needs that view's one-use permit as `{paidApproval: permit}`
 * (otherwise `paid_approval_required`, with nothing signed or sent), and the host's `approve` is not asked for it.
 */
export const openKeystoreWalletSession = createKeystoreWalletOpener({ compose: composeBuyerWithRequiredPass });

async function composeStages({ owner, journal, key, identityRecord, listings, purchases, participantImplementations, ...session } = {}, requirePass) {
  let walletClaim;
  try {
    const authority = createNodeAuthorityCapability({ owner, claim: () => walletClaim ?? fail('session_not_finalized') });
    const readAuthority = createAuthorityReader({ authority, identityRecord, claim: authority.claim, listings, purchases, participantImplementations });
    if (!activeRig() && new URL(owner.currentLocal().endpoint).protocol !== 'https:') fail('transport_mismatch'); // a plain-http reply carries no authentication
    const binding = await bindTp1Profile({ record: identityRecord, local: owner.currentLocal(), readAuthority });
    const composition = await buildNodeComposition({ ...session, owner, journal, key, admission: { binding, currentLocal: owner.currentLocal } }, false, requirePass);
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
    keyCopy = Uint8Array.from(key);
    if ((qualify !== undefined && (!seller || typeof qualify !== 'function')) || (readQualifiedBuild !== undefined && (!seller || typeof readQualifiedBuild !== 'function'))) fail('invalid_params');
    if (seller && typeof stateOwnership?.held !== 'function') fail('state_ownership_required');
    if (seller && !PAYMENT_EVIDENCE_APPROVAL_MEMBERS.every(name => typeof paymentEvidenceApproval?.[name] === 'function')) fail('invalid_params');
    const { Demos, validateMnemonic } = await loadNodeDemos();
    const expected = readExpectedPins(admission.binding, owner);
    if (!activeRig() && new URL(expected.endpoint).protocol !== 'https:') fail('transport_mismatch');
    const effectBoundary = finalizeEffectBoundary({ owner, journal, admission, stopped, feeCeilingOs, assertLocalEffectAdmission });
    const attempts = new AsyncLocalStorage(), selectedJournal = new AsyncLocalStorage();
    const gate = createEffectGate({ owner, expectedLocal: admission.binding.local, clock, qualify, passRequired: seller || requirePass, jobContextRequired: seller,
      admitLocal: assertLocalEffectAdmission });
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
    const transportOptions = { expected, transportOwner: owner, journal, fetchImpl, boundary: effectBoundary, now: () => clock.now(), stamps, reopenGrants: { consume: reopenGrants.consume },
      ...approvedSourcePolicy(), authorityBinding: admission.binding };
    let deliveryAuthority;
    if (requirePass && options.deliverySource !== undefined) {
      const { settlementPublication, deliveryPublication, ...source } = options.deliverySource;
      if (canonicalize(source) !== canonicalize(approvedSourcePolicy())) fail('transport_mismatch');
      deliveryAuthority = await admitTp1Authority(admission);
      transport = createDevnetDeliveryTransport({ ...transportOptions,
        settlementPublication: { ...settlementPublication, authority: deliveryAuthority },
        deliveryPublication: { ...deliveryPublication, authority: deliveryAuthority } });
    } else if (seller) {
      transport = createDevnetDemoTransport({ ...transportOptions, settlementPublication: publications?.settlementPublication, deliveryPublication: publications?.deliveryPublication,
        demoArtifactPublication: publications?.demoArtifactPublication, readReservedWrite: reserved => paymentEvidenceAdapter.readTransactionState(reserved),
        ...(approveConfirmedWrite === null ? {} : { approveConfirmedWrite: routeConfirmedWrite(approveConfirmedWrite, () => sellerAddress) }) });
    } else transport = createDevnetAgreementTransport(transportOptions);
    const transactionTransport = activeRig()
      ? await createRigAgreementWalletTransport(transport.profile(NODE_WALLET_RELAY_ORIGIN), { relayOrigin: NODE_WALLET_RELAY_ORIGIN })
      : createDevnetAgreementWalletTransport(transport.profile(NODE_WALLET_RELAY_ORIGIN), { relayOrigin: NODE_WALLET_RELAY_ORIGIN });
    const anchorJournal = Object.fromEntries(['get', 'put', 'withWalletLock'].map(name => [name, (...args) => (selectedJournal.getStore() ?? journal)[name](...args)]));
    // The keystore's paid writes are checked against the host's one-use approval at the wallet's approval step and before the inner signature.
    const requestLimit = createRequestFeeLimit({ EmbeddedWalletError });
    // `paidApproval` is made after the class that asks it, so each member looks it up when it is called.
    const paidSigning = requirePass ? Object.freeze(Object.fromEntries(['readHead', 'checkContent', 'saveKeyCall', 'keyCallStarts', 'abandon', 'maySignAgain'].map(name => [name, (...args) => paidApproval.paidSigning[name](...args)]))) : null;
    const paidChecks = requirePass ? { paidApprovalCheck: (callback, networkInfo) => paidApproval.approvalCheck(callback, networkInfo), keyCallStarts: content => paidApproval.keyCallStarts(content), refuseForm: cause => paidApproval.refuseForm(cause) } : { approvedContent: requestLimit.signedContentCheck };
    const NodeDemos = nodeDemosClass(Demos, { transport, rpcUrl: transactionTransport.rpcUrl, stamps, attempts, gate, boundary: effectBoundary, pinVersion: expected.pinVersion, approvedContent: paidChecks.approvedContent, keyCallStarts: paidChecks.keyCallStarts, refuseForm: paidChecks.refuseForm, paidSigning });
    session = createSdkWalletSession({ DemosCtor: NodeDemos, approve, isDacsProof, paidApprovalCheck: paidChecks.paidApprovalCheck, transactionTransport,
      validateMnemonic, anchorJournal, relayOrigin: NODE_WALLET_RELAY_ORIGIN, bindingRelay: createBindingRelay(transport), stamp: identity => stamps.next(identity), recordCause });
    const mnemonic = decodeMnemonic(keyCopy);
    await session.importMnemonic(mnemonic);
    // Routing identity outlives signing custody, which passive wallet.lock() clears.
    if (seller) sellerAddress = session.getPublicAccount().address;
    paidApproval = requirePass ? createPaidApproval({ session, transport, transactionTransport, relayOrigin: NODE_WALLET_RELAY_ORIGIN, feeCeilingOs, clock, journal: anchorJournal, projectPaidWrite, EmbeddedWalletError }) : null;
    const walletFactory = ({ anchorJournal: selected = journal } = {}) => admitPublicFactory(() => {
      // A failed answer's original error goes to the current pass's request-refusal callback, which is awaited before the answer is returned.
      const send = async request => {
        network.assertSame();
        const answer = await selectedJournal.run(selected, () => session.request(request));
        const cause = internalCauseOf(answer);
        const onRefusal = cause === undefined ? null : gate.currentPassRequestRefusal();
        if (onRefusal !== null) await onRefusal(cause);
        return answer;
      };
      return { ...(paidApproval ? paidApproval.viewFor(selected, send) : requestLimit.viewFor(send)), ...Object.fromEntries(PASSIVE_METHODS.map(name => [name, (...args) => session[name](...args)])) };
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
      owner, fetchImpl, stamps, stopped, recordCause, readQualifiedBuild, readHead: () => readSigningHead(transport), approvalTimer: () => startApprovalTimer(clock) })) : null;
    const wallet = walletFactory();
    network.assertSame();
    const composition = Object.freeze({ wallet, walletFactory, ...(paidApproval ? { preparePaidWrite: (...args) => wallet.preparePaidWrite(...args), authorizePaidWrite: (...args) => wallet.authorizePaidWrite(...args) } : {}), internalCauseOf, effectPass: gate.effectPass, runInEffectPass: gate.runInEffectPass, effectBoundary,
      transport: createHeldTransportFacade({ admission, transport }), ...(deliveryAuthority ? { deliveryAuthority } : {}),
      ...(seller ? { observer, paymentEvidenceAdapter } : {}),
      withheldReopen: Object.freeze({ register: scope => reopenGrants.register(scope), ...(seller ? { registerListingSignedHeld: scope => reopenGrants.registerListingSignedHeld(scope) } : {}),
        reopen: request => transport.reopenWithheldBroadcast(request),
        eligibility: scope => transport.reopenEligibility(scope) }),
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
