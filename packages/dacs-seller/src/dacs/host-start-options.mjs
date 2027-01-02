// What startSellerHost accepts. The caller passes the data directory and a capability factory, which the host calls once it
// holds the directory's state lock, and may pass a startup abort `signal` with its `abortDeadlineMs` (checked by
// host-startup-abort.mjs) and a `beforeListen` hook, which the host awaits just before it listens. The factory's result holds the capabilities named here. With its optional
// `afterFinalize` hook, the session capabilities come from the hook's result instead, once the wallet session is finalized.
import { isAbsolute } from 'node:path';
import { networkIdentityRecord } from '@kynesyslabs/dacs/rig';
import { KIT_TP1_VET_MODE } from '../host.mjs';
import { LISTING_VET_MODE } from './listing.mjs';
import { assertOneVetMode, sellerNetworkRelease } from './two-sided-release.mjs';
import { WireError } from '@kynesyslabs/dacs/wire';
import { OperationError } from '../operations.mjs';
import { isPrivateDirectory } from '../private-directory.mjs';
import { runtimeSupported } from '../seller-key.mjs';
import { boundedCall, isBoundedCallTimeout } from './bounded-call.mjs';

const START_OPTIONS = Object.freeze(['dataDirectory', 'buildCapabilities', 'signal', 'abortDeadlineMs', 'beforeListen', 'delegatedSessions']);
const REQUIRED = Object.freeze(['signer', 'listing', 'listener', 'buyerAccess', 'agreementAnchor', 'artifactAnchor', 'deliverableProducer',
  'demDeliveryContext', 'nativeDemDelivery', 'railAuthority', 'sessionAdmission', 'walletSession', 'participantImplementations', 'readCommitmentReceipt', 'receiptFeeCeilings']);
// The production wallet session builds the payment-evidence pair itself; any other walletSession needs both in the factory's result.
const PAYMENT_EVIDENCE_PAIR = Object.freeze(['nativePaymentEvidence', 'reconcilePaymentEvidence']);
const OPTIONAL = Object.freeze([...PAYMENT_EVIDENCE_PAIR, 'afterPaymentObservation', 'observeDemosTransfer', 'resumeDeliverableCreate', 'deliveryEvidenceEnabled', 'deliverySchemaVerifier', 'maxJobs', 'maxRecords', 'maxStartsPerHour',
  'maxReservationUnits', 'now', 'contextSessionState', 'publishSignedCreates', 'commitOnSignature', 'newOrdersUntil', 'afterFinalize', 'negotiation', 'negotiationPorts', 'negotiationNode', 'negotiationApprover']);
// The session capabilities an `afterFinalize` hook supplies; beside the production wallet session it also supplies nativeDemDelivery,
// which that session's anchor backs.
const SESSION_CAPABILITIES = Object.freeze(['agreementAnchor', 'demDeliveryContext', 'railAuthority', 'sessionAdmission', 'readCommitmentReceipt']);
const PRODUCTION_SESSION_CAPABILITIES = Object.freeze([...SESSION_CAPABILITIES, 'nativeDemDelivery']);
// The longest an identity observation waits for its connection read.
const IDENTITY_READ_TIMEOUT_MS = 10000;

const factoryRequired = (detail) => Object.assign(new TypeError(`host_capability_factory_required: startSellerHost takes { dataDirectory, buildCapabilities, signal?, abortDeadlineMs?, beforeListen?, delegatedSessions? }; ${detail}`),
  { code: 'host_capability_factory_required' });
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const hookNames = (productionPort) => (productionPort ? PRODUCTION_SESSION_CAPABILITIES : SESSION_CAPABILITIES);

/**
 * Admits startSellerHost's own options before any file is touched, and returns `{ dataDirectory, buildCapabilities, signal,
 * abortDeadlineMs, beforeListen }`, `signal` and `abortDeadlineMs` undefined when absent and not checked here (watchStartupAbort
 * checks them), and `beforeListen` undefined when absent. It admits the name `delegatedSessions` but never reads or returns its value:
 * that holds the seller's key, and startSellerHost takes it from its own options.
 * Throws OperationError `runtime_unsupported` on a Node version the seller does not support; then a TypeError with code
 * `host_capability_factory_required` when `options` is not an object holding only `dataDirectory`, a `buildCapabilities`
 * function and the optional `signal`, `abortDeadlineMs`, `beforeListen` function and `delegatedSessions` (a capability passed beside them, as the
 * host once took them, is refused this way); then a TypeError when `dataDirectory` is not the absolute real path of an existing
 * private directory owned by this user.
 */
export function admitStartOptions(options) {
  assertOneVetMode(KIT_TP1_VET_MODE, LISTING_VET_MODE);
  if (KIT_TP1_VET_MODE === 'counterparty') sellerNetworkRelease(networkIdentityRecord().chainIdentity);
  if (!runtimeSupported(process.version)) throw new OperationError('runtime_unsupported', `the seller host needs Node ^22.22.2 || ^24.15.0; this is ${process.version}`);
  if (!isPlainObject(options)) throw factoryRequired('its options are not an object');
  const extra = Object.keys(options).filter((key) => !START_OPTIONS.includes(key));
  if (extra.length) throw factoryRequired(`the capabilities come from buildCapabilities, not beside it: ${extra.join(', ')}`);
  if (typeof options.buildCapabilities !== 'function') throw factoryRequired('buildCapabilities must be a function');
  if (options.beforeListen !== undefined && typeof options.beforeListen !== 'function') throw factoryRequired('beforeListen must be a function');
  const { dataDirectory, buildCapabilities, signal, abortDeadlineMs, beforeListen } = options;
  if (typeof dataDirectory !== 'string' || !isAbsolute(dataDirectory)) throw new TypeError('dataDirectory must be an absolute path');
  if (!isPrivateDirectory(dataDirectory)) throw new TypeError('dataDirectory must be an existing private (mode 0700) directory owned by this user, given as its absolute real path');
  return { dataDirectory, buildCapabilities, signal, abortDeadlineMs, beforeListen };
}

/**
 * Checks the names in the capability factory's result. The production wallet session (`productionPort`) builds the payment-evidence
 * pair itself. For this port return the validated `{ newOrdersUntil }` in epoch milliseconds, required even with `afterFinalize`.
 * For other ports require both payment-evidence members and return the factory's result unchanged.
 * With an `afterFinalize` hook the session capabilities (see admitFinalizedCapabilities) come from the hook's result, so the
 * factory's result neither needs nor may carry them.
 * Throws a TypeError when the result is not an object, carries `dataDirectory`, has a name the host does not take, has an
 * `afterFinalize` that is not a function or a session capability beside it, lacks a required capability or gives an invalid production order limit.
 */
export function admitCapabilityNames(capabilities, { productionPort }) {
  if (!isPlainObject(capabilities)) throw new TypeError('buildCapabilities must resolve the host capabilities object');
  if (Object.hasOwn(capabilities, 'dataDirectory')) throw new TypeError('the capability factory\'s result must not carry dataDirectory; the host keeps the directory it locked');
  const unknown = Object.keys(capabilities).filter((key) => !REQUIRED.includes(key) && !OPTIONAL.includes(key));
  if (unknown.length) throw new TypeError(`unknown seller host option: ${unknown.join(', ')}`);
  const hooked = capabilities.afterFinalize !== undefined;
  if (hooked && typeof capabilities.afterFinalize !== 'function') throw new TypeError('afterFinalize must be a function');
  const fromHook = hooked ? hookNames(productionPort) : [];
  const beside = fromHook.filter((key) => Object.hasOwn(capabilities, key));
  if (beside.length) throw new TypeError(`with afterFinalize, ${beside.join(', ')} must come from the hook's result, not the capability factory's`);
  const missing = [...REQUIRED, ...(productionPort ? [] : PAYMENT_EVIDENCE_PAIR)].filter((key) => !fromHook.includes(key) && capabilities[key] == null);
  if (missing.length) throw new TypeError(`the seller host requires ${missing.join(', ')}`);
  if (productionPort) {
    const { newOrdersUntil } = capabilities;
    if (newOrdersUntil === undefined) throw new TypeError('the production walletSession requires newOrdersUntil in epoch milliseconds from buildCapabilities. '
      + 'The raw JSON envelope has record.payload.observedAt. Use evidence.observedAt from the verified payload returned by verifyDeploymentRecord '
      + 'or the verified readDeploymentEvidence reader. The CLI uses its internal lastNewOrderAt. Compute Math.max(0, evidence.observedAt + 30 * 86_400_000 '
      + '- 26 * 3_600_000 - listing.terms.deadlineSecAfterCommit * 1000).');
    return { newOrdersUntil: newOrdersUntilOption(newOrdersUntil) };
  }
  return capabilities;
}

/**
 * Returns the earlier of the factory's last order time (ms) and the deployment limit, when given.
 * Throws a TypeError for anything but a non-negative safe integer.
 */
export function newOrdersUntilOption(value, limit = Infinity) {
  if (value === undefined) return limit;
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError('newOrdersUntil must be a time in epoch milliseconds');
  return Math.min(value, limit);
}

/**
 * Checks the result of the factory's `afterFinalize` hook and returns it, unchanged. It holds exactly `agreementAnchor`,
 * `demDeliveryContext`, `railAuthority`, `sessionAdmission` and `readCommitmentReceipt`, and beside the production wallet session
 * (`productionPort`) also `nativeDemDelivery`. The payment-evidence pair is never the hook's.
 * Throws a TypeError when the result is not an object, carries a payment-evidence member beside the production wallet session
 * (productionPaymentPairOptionError's), has any other name, or lacks one of its capabilities.
 */
export function admitFinalizedCapabilities(value, { productionPort }) {
  if (!isPlainObject(value)) throw new TypeError('afterFinalize must resolve the session capabilities object');
  if (productionPort && PAYMENT_EVIDENCE_PAIR.some((key) => Object.hasOwn(value, key))) throw productionPaymentPairOptionError();
  const names = hookNames(productionPort);
  const unknown = Object.keys(value).filter((key) => !names.includes(key));
  if (unknown.length) throw new TypeError(`unknown afterFinalize member: ${unknown.join(', ')}`);
  const missing = names.filter((key) => value[key] == null);
  if (missing.length) throw new TypeError(`the seller host requires ${missing.join(', ')}`);
  return value;
}

/**
 * Returns `observeIdentity({ signal, timeoutMs })`, which asks `connectionAuthority` for its decision on the connection `local()`
 * names and resolves that decision's `chainIdentity`, or undefined when the reader has no authenticated decision. An already
 * aborted `signal` rejects with its reason before the read. The read waits at most `timeoutMs` ms and never more than 10,000
 * (10,000 when `timeoutMs` is not a positive safe integer), then rejects WireError `tp1_authority_timeout` with the deadline
 * as its cause; any other failure is the reader's own.
 */
export function connectionIdentityObserver({ connectionAuthority, local }) {
  return async ({ signal, timeoutMs } = {}) => {
    signal?.throwIfAborted();
    const bound = Number.isSafeInteger(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, IDENTITY_READ_TIMEOUT_MS) : IDENTITY_READ_TIMEOUT_MS;
    const decision = await boundedCall(() => connectionAuthority({ local: local(), sessionId: null, participants: [] }), { timeoutMs: bound })
      .catch((error) => { throw isBoundedCallTimeout(error) ? new WireError('tp1_authority_timeout', 500, undefined, error) : error; });
    return decision?.chainIdentity;
  };
}

/** Returns the TypeError for a payment-evidence pair given beside the production wallet session, whose own journal it is. */
export function productionPaymentPairOptionError() {
  return new TypeError('with the production walletSession, the payment-evidence journal is the session\'s: do not pass nativePaymentEvidence or reconcilePaymentEvidence');
}
