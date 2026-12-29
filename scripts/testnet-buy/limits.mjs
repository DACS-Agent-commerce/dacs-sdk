// Run guards for the testnet buy driver: one stop latch and its 30-minute deadline, the fee ceiling and the early
// full-debit check, labels for step errors, and the live purchase policy. Everything here is pure except
// openPurchasePolicy, which writes or reads one file in the run's state directory.
import { constants } from 'node:fs';
import * as nodeFs from 'node:fs/promises';
import { join } from 'node:path';
import { activeRig, assertRigWrite, stampEvidence } from '@kynesyslabs/dacs/rig';
import { OutboundError, PAID_WRITE_FEE_CEILING_OS, canonicalize } from '@kynesyslabs/dacs-client';

/** RUN_DEADLINE_MS is the run's hard stop: 30 minutes after armRunDeadline, the latch stops with reason `deadline`. */
export const RUN_DEADLINE_MS = 1_800_000;

// The SDK's positive OS amount rule; the client entries do not export it.
const POSITIVE_OS = /^[1-9][0-9]*$/;
const UNKNOWN_OUTCOME_CODES = new Set(['outcome_unknown', 'eb_readback_required', 'payment_recovery_uncertain']);
const POLICY_FILE = 'purchase-policy.json';
const POLICY_FILE_MAX_BYTES = 4096;
const POLICY_KEYS = ['use', 'origin', 'purpose', 'challengeTtlMs', 'handoffTtlMs'];
// The owner-approved testnet values. The origin is the service's own public address, so the config supplies it.
const APPROVED_TESTNET_POLICY = Object.freeze({ use: 'live-testnet', purpose: 'approve purchase', challengeTtlMs: 300_000, handoffTtlMs: 900_000 });
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/;
const IPV4_MAPPED_IPV6 = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/;
// Only tuples returned by validatePurchasePolicy are admitted, each on the network it was checked for (a rig profile's hash, or
// undefined for the public testnet); freezing a copy does not make one.
const admittedPolicies = new WeakMap();

const refusal = (Type, code, message, options) => Object.assign(new Type(message, options), { code });
const policyRefusal = (why, options) => refusal(TypeError, 'purchase_policy_invalid', `purchase policy ${why}`, options);

/**
 * createRunLatch() returns the run's one stop latch `{ stopped(), stop(reason), reason(), subscribe(listener) }`.
 * `stopped()` is a synchronous boolean that stays true once set. `stop` keeps the first reason only and calls each
 * current listener in the same turn; a listener that throws does not stop the others or undo the stop. `reason()` is
 * the first reason or null. `subscribe` calls the listener at once if the latch is already stopped, and returns an
 * unsubscribe function that may be called any number of times.
 */
export function createRunLatch() {
  let latched = false, firstReason = null;
  const listeners = new Set();
  const notify = (listener) => {
    try { listener(firstReason); } catch { /* a failing listener cannot undo the stop or skip the others */ }
  };
  return Object.freeze({
    stopped: () => latched,
    reason: () => firstReason,
    stop(reason) {
      if (latched) return;
      latched = true;
      firstReason = reason;
      const current = [...listeners];
      listeners.clear();
      current.forEach(notify);
    },
    subscribe(listener) {
      if (latched) { notify(listener); return () => {}; }
      // A wrapper per subscription, so one function subscribed twice is two entries.
      const entry = (reason) => listener(reason);
      listeners.add(entry);
      return () => { listeners.delete(entry); };
    },
  });
}

/**
 * armRunDeadline({ clock, latch }) sets one timer on the injected monotonic clock `{ now, setTimer, clearTimer }` that
 * calls `latch.stop('deadline')` after RUN_DEADLINE_MS. Returns `disarm()`, which clears that timer once however
 * often it is called.
 */
export function armRunDeadline({ clock, latch }) {
  const timer = clock.setTimer(() => latch.stop('deadline'), RUN_DEADLINE_MS);
  let armed = true;
  return () => {
    if (!armed) return;
    armed = false;
    clock.clearTimer(timer);
  };
}

/**
 * assertFeeCeiling(value) returns `value` when it is a positive decimal OS amount string no higher than the client's
 * PAID_WRITE_FEE_CEILING_OS. Throws TypeError `fee_ceiling_invalid` for any other shape and RangeError
 * `fee_ceiling_above_limit` above the limit.
 */
export function assertFeeCeiling(value) {
  if (typeof value !== 'string' || !POSITIVE_OS.test(value)) throw refusal(TypeError, 'fee_ceiling_invalid', 'the fee ceiling must be a positive decimal OS amount');
  if (BigInt(value) > BigInt(PAID_WRITE_FEE_CEILING_OS)) {
    throw refusal(RangeError, 'fee_ceiling_above_limit', `the fee ceiling is above the limit of ${PAID_WRITE_FEE_CEILING_OS} OS`);
  }
  return value;
}

/**
 * assertListingWithinLimit(verified, ceilingOs, transactionFeeOs) is the early form of the wallet's total-debit guard,
 * run before `prepare`. `verified` is the listing verifier's return; its normalized `price.amountOs` plus
 * `transactionFeeOs` (the network, RPC and additional fees as a non-negative bigint, without the separate gas
 * amount) is the full debit. Returns that debit as a bigint when it is at or under the run ceiling. Throws TypeError
 * `listing_not_transactable`, `listing_price_invalid` or `transaction_fee_invalid` for a missing or malformed input,
 * the fee ceiling errors of assertFeeCeiling, and RangeError `write-fee-cap` for a debit over the ceiling.
 */
export function assertListingWithinLimit(verified, ceilingOs, transactionFeeOs) {
  if (verified?.transactable !== true) throw refusal(TypeError, 'listing_not_transactable', 'the verified Listing is not transactable');
  const amountOs = verified.price?.amountOs;
  if (typeof amountOs !== 'string' || !POSITIVE_OS.test(amountOs)) throw refusal(TypeError, 'listing_price_invalid', 'the verified Listing has no positive OS price');
  if (typeof transactionFeeOs !== 'bigint' || transactionFeeOs < 0n) throw refusal(TypeError, 'transaction_fee_invalid', 'the transaction fee must be a non-negative bigint OS amount');
  const debitOs = BigInt(amountOs) + transactionFeeOs;
  if (debitOs > BigInt(assertFeeCeiling(ceilingOs))) throw refusal(RangeError, 'write-fee-cap', 'the price and fees together are over the run fee ceiling');
  return debitOs;
}

/**
 * classifyStepError(error) returns `{ code, causeCode, unknown }` for anything a step threw. `code` is the error's
 * string code, or `outbound_<kind>` for an OutboundError without one; `causeCode` is its cause's string code. `unknown`
 * is true when the effect may have happened: `outcome_unknown`, `eb_readback_required`, an OutboundError timeout, a
 * `stage` ending in `-unknown`, `broadcast_rejected` with retained data, or no string code at all. Never throws.
 */
export function classifyStepError(error) {
  const ownCode = typeof error?.code === 'string' ? error.code : undefined;
  const causeCode = typeof error?.cause?.code === 'string' ? error.cause.code : undefined;
  const outbound = error instanceof OutboundError;
  const unknown = ownCode === undefined || UNKNOWN_OUTCOME_CODES.has(ownCode) || (outbound && error.kind === 'timeout')
    || (typeof error?.stage === 'string' && error.stage.endsWith('-unknown'))
    || (ownCode === 'broadcast_rejected' && error.data != null);
  return { code: ownCode ?? (outbound ? `outbound_${error.kind}` : undefined), causeCode, unknown };
}

const isBlockedIpv4 = (host) => {
  const match = IPV4.exec(host);
  if (!match) return false;
  const [a, b] = [Number(match[1]), Number(match[2])];
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
};

const isBlockedIpv6 = (host) => {
  if (!host.startsWith('[')) return false;
  const address = host.slice(1, -1);
  if (address === '::' || address === '::1') return true;
  const mapped = IPV4_MAPPED_IPV6.exec(address);
  if (mapped) {
    const [high, low] = [parseInt(mapped[1], 16), parseInt(mapped[2], 16)];
    return isBlockedIpv4(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
  }
  const first = address.startsWith('::') ? 0 : parseInt(address.split(':')[0], 16);
  // fe80::/10 is link-local and fc00::/7 unique-local.
  return (first & 0xffc0) === 0xfe80 || (first & 0xfe00) === 0xfc00;
};

/**
 * Returns why an origin is not bare public HTTPS, or null; shared by policy and directory admission. Under a rig profile an origin
 * is admitted only when the profile lists it for `role`, `directory` or `policy`.
 */
export function originProblem(origin, role = 'directory') {
  const rig = activeRig();
  if (rig) return (role === 'policy' ? rig.policyOrigins : rig.directoryOrigins).includes(origin) ? null : 'is not listed for this role in the rig profile';
  if (typeof origin !== 'string' || !URL.canParse(origin)) return 'is not a URL';
  const url = new URL(origin);
  if (url.protocol !== 'https:' || url.origin !== origin) return 'must be a bare HTTPS origin with no credentials, path, query or fragment';
  const host = url.hostname.replace(/\.$/, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host === 'invalid' || host.endsWith('.invalid')) return 'must not be a local or fixture name';
  if (isBlockedIpv4(host) || isBlockedIpv6(host)) return 'must not be a loopback, private, link-local or unspecified address';
  return null;
}

/**
 * validatePurchasePolicy(policy) checks a parsed purchase-policy config and returns the frozen tuple
 * `{ use, origin, purpose, challengeTtlMs, handoffTtlMs }`. The config must hold exactly those five fields with the
 * approved testnet values and a public HTTPS origin, or one of the active rig profile's policy origins. Reads no file. Throws
 * TypeError `purchase_policy_invalid`.
 */
export function validatePurchasePolicy(policy) {
  const prototype = policy !== null && typeof policy === 'object' ? Object.getPrototypeOf(policy) : undefined;
  if (prototype !== Object.prototype && prototype !== null) throw policyRefusal('must be a plain object');
  const keys = Object.keys(policy);
  if (keys.length !== POLICY_KEYS.length || !POLICY_KEYS.every((key) => keys.includes(key))) throw policyRefusal(`must have exactly the fields ${POLICY_KEYS.join(', ')}`);
  for (const [key, value] of Object.entries(APPROVED_TESTNET_POLICY)) {
    if (policy[key] !== value) throw policyRefusal(`${key} must be the approved testnet value`);
  }
  const problem = originProblem(policy.origin, 'policy');
  if (problem) throw policyRefusal(`origin ${problem}`);
  const tuple = Object.freeze(Object.fromEntries(POLICY_KEYS.map((key) => [key, policy[key]])));
  admittedPolicies.set(tuple, activeRig()?.hash);
  return tuple;
}

async function withHandle(opening, work) {
  const handle = await opening;
  try { return await work(handle); } finally { await handle.close(); }
}

async function persistPolicy(fsOps, stateDir, path, bytes) {
  await withHandle(fsOps.open(path, 'wx', 0o600), async (file) => { await file.writeFile(bytes, 'utf8'); await file.sync(); });
  await withHandle(fsOps.open(stateDir, 'r'), (dir) => dir.sync());
}

async function compareRetainedPolicy(fsOps, path, bytes) {
  // No link is followed, and a FIFO or device cannot block the open.
  const opening = fsOps.open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch((cause) => { throw policyRefusal('file could not be opened as a file without following links', { cause }); });
  await withHandle(opening, async (file) => {
    const info = await file.stat();
    if (!info.isFile() || info.size > POLICY_FILE_MAX_BYTES) throw policyRefusal('file is not a small regular file');
    if ((await file.readFile('utf8')) !== bytes) throw policyRefusal('differs from the tuple kept when the purchase started');
  });
}

/**
 * openPurchasePolicy({ stateDir, mode, policy, fsOps }) keeps or checks the run's policy in `<stateDir>/purchase-policy.json`.
 * `policy` must be a tuple returned by validatePurchasePolicy and `mode` `buy` or `readback`; otherwise it refuses before
 * any file call. On `buy` it creates the file exclusively with mode 0600 and syncs the file and the directory; on
 * `readback` it opens the file without following links and requires the same canonical bytes. Under a rig profile the file also
 * carries the profile's stamp, and the tuple must have been checked under that profile. `fsOps` is the `open` seam,
 * `node:fs/promises` by default. Returns the same tuple. Throws TypeError `purchase_policy_invalid`, the profile's own refusal
 * when its scope may not write, or the file system's own error when the `buy` file cannot be created.
 */
export async function openPurchasePolicy({ stateDir, mode, policy, fsOps = nodeFs }) {
  if (!admittedPolicies.has(policy)) throw policyRefusal('was not returned by validatePurchasePolicy');
  if (admittedPolicies.get(policy) !== activeRig()?.hash) throw policyRefusal('was checked for another network');
  if (mode !== 'buy' && mode !== 'readback') throw policyRefusal('mode must be buy or readback');
  if (mode === 'buy') assertRigWrite();
  const path = join(stateDir, POLICY_FILE);
  const bytes = `${canonicalize(stampEvidence(policy))}\n`;
  if (mode === 'buy') await persistPolicy(fsOps, stateDir, path, bytes);
  else await compareRetainedPolicy(fsOps, path, bytes);
  return policy;
}
