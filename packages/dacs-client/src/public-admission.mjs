import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { assertTp1Binding } from '@kynesyslabs/dacs/wire';
import { OperationError } from './client-errors.mjs';
import { purchaseActionsAdmitted } from './dacs/purchase-actions-admitted.mjs';
import { hasRfqPaymentTerms, rfqPaymentRecord } from './dacs/rfq-payment-record.mjs';
import { verifiedRangeListing } from './dacs/rfq-window.mjs';
import { SDK_GAS_OS, signedFeeOs, signedFeesOs } from './wallet/signed-write-fees.mjs';
import { bindHostStop, createHostStop, isHostStopRefusal } from './host-stop.mjs';

export { purchaseActionsAdmitted };

// Only the private negotiation host can drive a range purchase. Check both
// retained markers before expiry or recovery, even when one record is lost.
export function assertPublicPurchase(operation, verification) {
  if (verification?.listing?.pricing?.kind === 'negotiable'
    || verification?.verifiedListing?.listing?.pricing?.kind === 'negotiable'
    || verification?.pricing?.kind === 'negotiable'
    || hasRfqPaymentTerms(operation)) {
    throw new OperationError('profile_not_admitted', 'Negotiated purchases are held on the public purchase path.');
  }
}

export const buyerAdmission = host => !host ? assertPublicPurchase : (operation, verification, accountId) => {
  if (operation ? operation.accountId === host.accountId && operation.terms?.protocol?.partyCheck === 'two-sided'
      && operation.terms.protocol.substrate === 'source-pinned-native-rfq'
      && operation.state?.protocol?.listing?.pricing?.kind === 'negotiable'
      : accountId === host.accountId && (verifiedRangeListing(verification) !== null
        || (verification?.transactable && verification.listing?.pricing?.kind === 'negotiable'))) return;
  assertPublicPurchase(operation, verification);
};

const ADMISSION_MEMBERS = 'binding,currentLocal';
const UNTRUSTED_OPTIONS = ['profile', 'record', 'identityRecord', 'actionsAdmitted'];
const NODE_VERSION = /^v(\d+)\.(\d+)\.(\d+)$/;

/** K0's aggregate deadline for the authority read behind one admitted call. */
export const AUTHORITY_READ_DEADLINE_MS = 10_000;

/** A positive OS amount: decimal digits with no sign, point or leading zero. Used for the host's fee ceiling for each write and the purchase total. */
export const POSITIVE_OS_AMOUNT = /^[1-9][0-9]*$/;

/** The storage fee held for a buyer Agreement CREATE, in OS: the native wallet bounds a CREATE at 24 KiB, charged 1 DEM per 10 KiB, so three chunks. The client root re-exports it. */
export const CREATE_STORAGE_RESERVE_OS = '3000000000';

/** Returns the cost of both writes at the quoted fee plus the maximum Agreement storage, in OS. */
export function expectedPurchaseChargeOs(fee) {
  return 2n * fee + BigInt(CREATE_STORAGE_RESERVE_OS);
}

function unreadableCharge(cause) {
  throw new OperationError('write-fee-cap', 'the signed Agreement CREATE cost cannot be read', { reason: 'agreement_fee_unreadable' }, { cause });
}

/** Returns the purchase's signed CREATE cost in OS. Throws OperationError(write-fee-cap) for an unreadable charge. */
export function retainedCreateChargeOs(operation) {
  const agreement = operation?.state?.protocol?.agreement;
  const signed = agreement?.signedProjection;
  const content = signed?.content;
  const buyer = operation?.terms?.buyer?.wallet;
  if (operation?.kind !== 'purchase' || !buyer || content?.from !== buyer || !Array.isArray(content.gcr_edits)
    || signed.hash !== agreement.anchorReceipt?.transactionRef?.value) unreadableCharge();
  let hash;
  try { hash = sha256Hex(JSON.stringify(content)); } catch (cause) { unreadableCharge(cause); }
  if (hash !== signed.hash) unreadableCharge();
  const fees = signedFeesOs(content.transaction_fee);
  const edits = content.gcr_edits.filter((edit) => edit?.type === 'balance');
  if (fees === null || edits.length !== 2) unreadableCharge();
  return edits.reduce((total, edit) => {
    const amount = signedFeeOs(edit.amount);
    if (edit.operation !== 'remove' || edit.account !== buyer || amount === null) unreadableCharge();
    return total + BigInt(amount);
  }, fees);
}

/** Returns decimal OS left after gas and any public Agreement CREATE. */
export function paymentFeeAllowanceOs(operation, feeCeilingOs) {
  const rfq = hasRfqPaymentTerms(operation);
  if (rfq && !rfqPaymentRecord(operation)) throw new OperationError('write-fee-cap', 'the negotiated payment record cannot be verified');
  const used = (rfq ? 0n : retainedCreateChargeOs(operation)) + SDK_GAS_OS;
  assertWithinFeeCeiling(feeCeilingOs, used);
  return String(BigInt(feeCeilingOs) - used);
}

/** Returns the payment pass limit including gas, or throws the same OperationError as paymentFeeAllowanceOs. The client root exports this one. */
export function paymentFeeCeilingOs(operation, feeCeilingOs) {
  return String(BigInt(paymentFeeAllowanceOs(operation, feeCeilingOs)) + SDK_GAS_OS);
}

/**
 * assertWithinFeeCeiling(feeCeilingOs, fee) returns undefined when a write fee or purchase total (a non-negative bigint) is at most
 * `feeCeilingOs`; a fee equal to the ceiling passes. The amount the write pays is not part of the comparison. It throws
 * OperationError(write-fee-cap), as the wallet's effect boundary does, when the fee is over the ceiling, and also when the ceiling is not a
 * positive OS amount or the fee is not a non-negative bigint.
 */
export function assertWithinFeeCeiling(feeCeilingOs, fee) {
  if (typeof feeCeilingOs !== 'string' || !POSITIVE_OS_AMOUNT.test(feeCeilingOs) || typeof fee !== 'bigint' || fee < 0n || fee > BigInt(feeCeilingOs)) {
    throw new OperationError('write-fee-cap', 'effect refused: write-fee-cap');
  }
}

/**
 * assertWriteWithinFeeCeiling(feeCeilingOs, chain) reads the network fee once with `chain.getTransactionFees()` and applies
 * assertWithinFeeCeiling, then returns the fee it read (a bigint, in OS). A fee that cannot be read refuses OperationError(write-fee-cap)
 * with the read's error as its cause.
 */
export async function assertWriteWithinFeeCeiling(feeCeilingOs, chain) {
  let fee;
  try {
    fee = await chain.getTransactionFees();
  } catch (error) {
    throw new OperationError('write-fee-cap', 'effect refused: write-fee-cap', undefined, { cause: error });
  }
  assertWithinFeeCeiling(feeCeilingOs, fee);
  return fee;
}

/** Returns the refusal every held or unverified action gets: OperationError(profile_not_admitted) carrying the original `cause`, if any. */
export function notAdmittedError(cause) {
  return new OperationError('profile_not_admitted', 'Purchase actions are held: no coordinated Standard release and authenticated session/participant profile tuple is admitted.',
    undefined, cause === undefined ? undefined : { cause });
}

function runtimeSupported(version) {
  const match = NODE_VERSION.exec(version);
  if (!match) return false;
  const major = Number(match[1]), minor = Number(match[2]), patch = Number(match[3]);
  return (major === 22 && (minor > 22 || (minor === 22 && patch >= 2))) || (major === 24 && minor >= 15);
}

/** assertPurchaseRuntime(version) returns undefined when `version` (a process.version string) is ^22.22.2 || ^24.15.0, and throws OperationError(runtime_unsupported) naming it otherwise, including for text that is not a version. */
export function assertPurchaseRuntime(version) {
  if (!runtimeSupported(version)) throw new OperationError('runtime_unsupported', `purchases need Node ^22.22.2 || ^24.15.0; this is ${String(version)}`);
}

/** readAdmission(options) checks only the exact `admission: {binding, currentLocal}` shape and that no untrusted option is present; it calls neither member. Returns them, or throws TypeError(admission_required | admission_input_untrusted). */
export function readAdmission(options) {
  const admission = options?.admission;
  if (admission === null || typeof admission !== 'object' || Object.keys(admission).sort().join() !== ADMISSION_MEMBERS
    || typeof admission.binding !== 'object' || admission.binding === null || typeof admission.currentLocal !== 'function') {
    throw new TypeError('admission_required');
  }
  if (UNTRUSTED_OPTIONS.some((name) => name in options)) throw new TypeError('admission_input_untrusted');
  return { binding: admission.binding, currentLocal: admission.currentLocal };
}

// `passiveOnly` is exactly true or absent.
function readPassiveOnly(options) {
  if (options.passiveOnly !== undefined && options.passiveOnly !== true) throw new TypeError('passive_only_invalid');
  return options.passiveOnly === true;
}

// The host's fee ceiling for each write and the purchase total and the chain that reads each write's network fee. Checks the fee reader's shape only;
// it is never called here, so construction reads nothing. The checked options reach the factory unchanged.
function readFeeCeiling({ feeCeilingOs, chain }) {
  if (typeof feeCeilingOs !== 'string' || !POSITIVE_OS_AMOUNT.test(feeCeilingOs) || typeof chain?.getTransactionFees !== 'function') {
    throw new TypeError('fee_ceiling_required');
  }
}

// Step 3: the wire's binding check, bounded by the read deadline. The timer is
// cleared on every path; a late answer finds the race already settled. Returns
// the canonical text of the connection that was checked, taken before the
// await: a host's live object may change while the authority read is pending.
async function checkBinding({ binding, currentLocal }) {
  let local, checked, timer;
  try {
    local = currentLocal();
    checked = canonicalize(local);
  } catch (error) {
    throw notAdmittedError(error);
  }
  const deadline = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new OperationError('tp1_authority_timeout', 'the authority read did not answer in time')), AUTHORITY_READ_DEADLINE_MS);
  });
  try {
    await Promise.race([assertTp1Binding(binding, local), deadline]);
  } catch (error) {
    throw notAdmittedError(error);
  } finally {
    clearTimeout(timer);
  }
  return checked;
}

// Step 3a, synchronous: the hold and the actor's connection are as they were when the check began.
function assertUnchangedSinceCheck(checkedText, currentLocal) {
  if (!purchaseActionsAdmitted()) throw notAdmittedError();
  let unchanged;
  try {
    unchanged = canonicalize(currentLocal()) === checkedText;
  } catch (error) {
    throw notAdmittedError(error);
  }
  if (!unchanged) throw notAdmittedError(new OperationError('tp1_local_binding_changed', 'the actor\'s connection changed during the admission check'));
}

async function callAdmitted(original, receiver, args, admission, purchase, hostStop, stopRefused) {
  const assertNotStopped = () => {
    try { hostStop.assert(); } catch (refusal) { stopRefused?.(refusal); throw refusal; }
  };
  if (!purchaseActionsAdmitted()) throw notAdmittedError();
  if (purchase) assertPurchaseRuntime(process.version);
  assertNotStopped();
  const checkedText = await checkBinding(admission);
  assertUnchangedSinceCheck(checkedText, admission.currentLocal);
  assertNotStopped();
  try { return await original.apply(receiver, args); } catch (error) {
    if (isHostStopRefusal(error)) stopRefused?.(error);
    throw error;
  }
}

/**
 * admitPublicFactory(factory, {passive, purchase, hostStop, feeCeiling, onStopRefused, onCreated}) returns a factory that requires `admission: {binding, currentLocal}` and returns a frozen object
 * whose function members are Promise-returning, except the names in `passive`, which pass through unchanged. Each wrapped call, in order: refuses while the
 * hold is held, checks the Node floor when `purchase` is set, refuses while the host stop answers stopped (only when `hostStop` is set and the factory was given
 * `stopped`), awaits the wire's binding check under AUTHORITY_READ_DEADLINE_MS, re-checks the hold and `currentLocal()` synchronously, reads the host stop
 * again in the same synchronous step, then invokes the original once with its receiver and arguments. When either stop read refuses, or the
 * original rejects with a host stop refusal, `onStopRefused(original, name, args, refusal)` runs before the refusal is thrown. `actionsAdmitted` is a construction-time snapshot, never
 * authority. `onCreated(publicObject, original)` runs once after construction.
 * When `hostStop` is set, `passiveOnly: true` builds the object from the names in `passive` and the non-function members only: no other function is wrapped or exposed.
 * When `feeCeiling` is set, a factory that is not `passiveOnly` also requires `feeCeilingOs`, the host's fee ceiling for each write and the purchase total as a positive OS amount, and a
 * `chain` with a `getTransactionFees` function, which is not called here; there is no default, and no option the caller passes turns the check off.
 * Throws, in this order and before building anything: TypeError(admission_required | admission_input_untrusted); for purchase factories, OperationError(runtime_unsupported);
 * TypeError(stop_seam_invalid); when `hostStop` is set, TypeError(passive_only_invalid) for a `passiveOnly` that is neither true nor absent; and when `feeCeiling`
 * is set, TypeError(fee_ceiling_required) for a missing or malformed `feeCeilingOs` or a `chain` without `getTransactionFees`.
 * Wrapped calls reject with OperationError(profile_not_admitted) carrying the cause, or with writes_stopped, stop_check_failed or stop_check_invalid, or runtime_unsupported or the original's own error.
 */
export function admitPublicFactory(factory, { passive = [], purchase = false, hostStop = false, feeCeiling = false, onStopRefused, onCreated } = {}) {
  const passiveNames = new Set(passive);
  return function admittedFactory(options) {
    const admission = readAdmission(options);
    if (purchase) assertPurchaseRuntime(process.version);
    const gate = createHostStop(hostStop ? options.stopped : undefined);
    const passiveOnly = hostStop && readPassiveOnly(options);
    if (feeCeiling && !passiveOnly) readFeeCeiling(options);
    const factoryOptions = { ...options };
    factoryOptions.admission = admission;
    const original = factory(factoryOptions);
    const members = Object.entries(original).flatMap(([name, value]) => {
      if (typeof value !== 'function' || passiveNames.has(name)) return [[name, value]];
      if (passiveOnly) return [];
      return [[name, function admittedAction(...args) {
        return callAdmitted(value, original, args, admission, purchase, gate, onStopRefused && (refusal => onStopRefused(original, name, args, refusal)));
      }]];
    });
    const publicObject = Object.freeze({ ...Object.fromEntries(members), actionsAdmitted: purchaseActionsAdmitted() });
    if (hostStop) bindHostStop(publicObject, options.stopped);
    onCreated?.(publicObject, original);
    return publicObject;
  };
}
