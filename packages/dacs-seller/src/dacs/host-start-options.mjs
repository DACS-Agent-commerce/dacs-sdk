// What startSellerHost accepts. The caller passes two options: the data directory and a capability factory, which the host
// calls once it holds the directory's state lock. The factory's result holds the capabilities named here.
import { isAbsolute } from 'node:path';
import { OperationError } from '../operations.mjs';
import { isPrivateDirectory } from '../private-directory.mjs';
import { runtimeSupported } from '../seller-key.mjs';

const START_OPTIONS = Object.freeze(['dataDirectory', 'buildCapabilities']);
const REQUIRED = Object.freeze(['signer', 'listing', 'listener', 'buyerAccess', 'agreementAnchor', 'artifactAnchor', 'deliverableProducer',
  'demDeliveryContext', 'nativeDemDelivery', 'railAuthority', 'sessionAdmission', 'walletSession', 'participantImplementations', 'readCommitmentReceipt', 'receiptFeeCeilings']);
// The production wallet session builds the payment-evidence pair itself; any other walletSession needs both in the factory's result.
const PAYMENT_EVIDENCE_PAIR = Object.freeze(['nativePaymentEvidence', 'reconcilePaymentEvidence']);
const OPTIONAL = Object.freeze([...PAYMENT_EVIDENCE_PAIR, 'afterPaymentObservation', 'observeDemosTransfer', 'resumeDeliverableCreate', 'deliveryEvidenceEnabled', 'deliverySchemaVerifier', 'maxJobs', 'maxRecords',
  'maxReservationUnits', 'now', 'contextSessionState', 'publishSignedCreates']);

const factoryRequired = (detail) => Object.assign(new TypeError(`host_capability_factory_required: startSellerHost takes { dataDirectory, buildCapabilities }; ${detail}`),
  { code: 'host_capability_factory_required' });
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * Admits startSellerHost's own options before any file is touched, and returns `{ dataDirectory, buildCapabilities }`.
 * Throws OperationError `runtime_unsupported` on a Node version the seller does not support; then a TypeError with code
 * `host_capability_factory_required` when `options` is not an object holding only `dataDirectory` and a `buildCapabilities`
 * function (a capability passed beside them, as the host once took them, is refused this way); then a TypeError when
 * `dataDirectory` is not the absolute real path of an existing private directory owned by this user.
 */
export function admitStartOptions(options) {
  if (!runtimeSupported(process.version)) throw new OperationError('runtime_unsupported', `the seller host needs Node ^22.22.2 || ^24.15.0; this is ${process.version}`);
  if (!isPlainObject(options)) throw factoryRequired('its options are not an object');
  const extra = Object.keys(options).filter((key) => !START_OPTIONS.includes(key));
  if (extra.length) throw factoryRequired(`the capabilities come from buildCapabilities, not beside it: ${extra.join(', ')}`);
  if (typeof options.buildCapabilities !== 'function') throw factoryRequired('buildCapabilities must be a function');
  const { dataDirectory, buildCapabilities } = options;
  if (typeof dataDirectory !== 'string' || !isAbsolute(dataDirectory)) throw new TypeError('dataDirectory must be an absolute path');
  if (!isPrivateDirectory(dataDirectory)) throw new TypeError('dataDirectory must be an existing private (mode 0700) directory owned by this user, given as its absolute real path');
  return { dataDirectory, buildCapabilities };
}

/**
 * Checks the names in the capability factory's result and returns the result itself, unchanged. `productionPort` says whether its
 * `walletSession` is the production port, which builds the payment-evidence pair itself; with any other port the result needs both.
 * Throws a TypeError when the result is not an object, carries `dataDirectory`, has a name the host does not take, or lacks a
 * required capability.
 */
export function admitCapabilityNames(capabilities, { productionPort }) {
  if (!isPlainObject(capabilities)) throw new TypeError('buildCapabilities must resolve the host capabilities object');
  if (Object.hasOwn(capabilities, 'dataDirectory')) throw new TypeError('the capability factory\'s result must not carry dataDirectory; the host keeps the directory it locked');
  const unknown = Object.keys(capabilities).filter((key) => !REQUIRED.includes(key) && !OPTIONAL.includes(key));
  if (unknown.length) throw new TypeError(`unknown seller host option: ${unknown.join(', ')}`);
  const missing = [...REQUIRED, ...(productionPort ? [] : PAYMENT_EVIDENCE_PAIR)].filter((key) => capabilities[key] == null);
  if (missing.length) throw new TypeError(`the seller host requires ${missing.join(', ')}`);
  return capabilities;
}

/** Returns the TypeError for a payment-evidence pair given beside the production wallet session, whose own journal it is. */
export function productionPaymentPairOptionError() {
  return new TypeError('with the production walletSession, the payment-evidence journal is the session\'s: do not pass nativePaymentEvidence or reconcilePaymentEvidence');
}
