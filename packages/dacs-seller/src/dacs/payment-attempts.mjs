// The state lock and the wire attempt have different lifetimes. Keep the exact holder with the
// accounting result so a successor can compare both before ending a payment attempt.
import { randomBytes } from 'node:crypto';
import { closeSync, constants, fsyncSync, linkSync, lstatSync, openSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalize } from '@kynesyslabs/dacs';
import { assertRigWrite, stampEvidence } from '@kynesyslabs/dacs/rig';
import { DACS_SELLER_HTTP_PATHS, inspectWireOperation, wireOperationBinding, wireOperationId } from '@kynesyslabs/dacs/wire';
import { sellerPayment } from './seller-payment-continuation.mjs';
import { sellerLockProof, sellerStateHolderState } from '../devnet-demo/seller-state-lock.mjs';
import { leaseFile, PROCESS_LEASE_ID, PROCESS_NAMESPACE } from './process-lease.mjs';
import { kitOperationAdmitted } from '../kit-operation-guard.mjs';

const accounts = new WeakMap();
const payments = DACS_SELLER_HTTP_PATHS.payments;

// Compare the kernel lock on the same file, in the same process namespace. A record without
// this identity keeps the usual lease. Neither a process number nor a timestamp proves exit.
function leaseIdentity(directory, id) {
  try {
    const file = lstatSync(leaseFile(directory, id), { bigint: true });
    return file.isFile() ? `${file.dev}:${file.ino}` : null;
  } catch { return null; }
}

function exited(directory, lock, holder) {
  try {
    const { text, lease } = JSON.parse(holder);
    if (typeof text !== 'string' || text === lock.text || typeof lease !== 'string' || !PROCESS_NAMESPACE?.pids) return false;
    const record = JSON.parse(text);
    if (record.namespace?.ns !== PROCESS_NAMESPACE.ns || sellerStateHolderState(directory, text).state !== 'exited') return false;
    return leaseIdentity(directory, record.process) === lease;
  } catch { return false; }
}

export function bindPaymentAttempts(accounting, db, directory) {
  const lock = sellerLockProof(directory);
  if (lock) {
    const holder = canonicalize({ text: lock.text, lease: leaseIdentity(directory, PROCESS_LEASE_ID) });
    accounts.set(accounting, { db, lock, holder, directory, journalDirectory: join(directory, 'wire-journal') });
  }
}

// A null effect checks ownership before the charge. Check again when saving the result in its transaction.
export function recordPaymentAttempt(accounting, key, payload, effect) {
  const account = accounts.get(accounting);
  if (effect === null && sellerPayment.owns(payload, accounting) && !sellerPayment.boundTo(payload, account?.journalDirectory)) {
    throw new Error('payment attempt requires the seller state lock');
  }
  if (!account || payload.path !== payments || effect?.state === 'completed') return;
  const { db, lock } = account;
  if (!lock.held() || (effect !== null && effect.operationId !== wireOperationId(payload))) throw new Error('payment attempt requires the seller state lock');
  if (effect === null) return;
  db.prepare('INSERT INTO kit_payment_attempts (key, binding, attempt, leaseUntil, holder) VALUES (?, ?, ?, ?, ?)')
    .run(key, wireOperationBinding(payload), effect.attempt, effect.leaseUntil, account.holder);
}

// Publish the wire journal's ordinary superseded end. A concurrent completion wins by the
// same exclusive link. The end spends a crash attempt and supplies no outcome or slot release.
function endAttempt(directory, operationId, attempt, current) {
  assertRigWrite();
  const end = canonicalize(stampEvidence({ operationId, attempt, superseded: true, outcome: null }));
  const temporary = join(directory, `tmp-${randomBytes(16).toString('hex')}`);
  let failure = null, linked = false;
  const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    try { writeFileSync(fd, end); fsyncSync(fd); } finally { closeSync(fd); }
    if (current()) {
      try { linkSync(temporary, join(directory, `o-${operationId}-${attempt}.end`)); linked = true; }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
  } catch (error) { failure = { error }; }
  try { unlinkSync(temporary); } catch (cleanup) {
    const primary = failure?.error;
    if (!(primary instanceof Error)) throw cleanup;
    if (Object.isExtensible(primary) && !Object.hasOwn(primary, 'cleanupError')) Object.defineProperty(primary, 'cleanupError', { value: cleanup });
  }
  if (failure) throw failure.error;
  if (!linked) return false;
  const parent = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(parent); } finally { closeSync(parent); }
  return true;
}

// The host's own pass and a buyer's authenticated payment retry both require the saved payer and transaction.
// All reads are synchronous. Repeat the comparisons after staging the end, immediately before its exclusive link.
export function endExitedPaymentAttempt(wire, agent, request, body, inspection) {
  return checkPaymentEnd(wire, agent, request, body, inspection);
}

function checkPaymentEnd(wire, agent, request, body, inspection, chargedHolder) {
  if (request.path !== payments || !kitOperationAdmitted()) return false;
  const account = accounts.get(wire.store?.reservationAccounting);
  if (!account || wire.journal.directory !== account.journalDirectory) return false;
  const view = inspection ?? inspectWireOperation(wire.journal, request);
  if (view.state !== 'pending' || view.binding !== wireOperationBinding(request)) return false;
  if (!inspection && wire.store.reservationAccounting.reservedRequest(request) && !sellerPayment.owns(request, wire.store.reservationAccounting)) return false;
  const { lock, db, directory, journalDirectory } = account;
  const { attempt, leaseUntil, binding, requestHash } = view;
  const at = wire.journal.now();
  // After the charge, let the journal apply its ordinary lease rule in reserve().
  // Before the charge a prepared handover still requires a live lease.
  if (at >= leaseUntil) return chargedHolder !== undefined;
  const operationId = wireOperationId(request);
  // Allow one early recovery during a lease. A later owner can still use the ordinary lease path.
  const earlier = db.prepare(`SELECT 1 FROM kit_payment_attempts a JOIN kit_reservations r ON r.key = a.key
    WHERE r.jobId = ? AND r.operationId = ? AND a.attempt < ? AND a.leaseUntil > ? LIMIT 1`);
  if (earlier.get(request.jobId, operationId, attempt, at)) return false;
  const statement = db.prepare(`SELECT a.holder FROM kit_payment_attempts a JOIN kit_reservations r ON r.key = a.key
    WHERE r.jobId = ? AND r.route = ? AND r.operationId = ? AND r.requestHash = ? AND r.state IN ('new', 'recover')
      AND r.rev = 2 AND a.binding = ? AND a.attempt = ? AND a.leaseUntil = ?`);
  const owner = () => statement.get(request.jobId, payments, operationId, requestHash, binding, attempt, leaseUntil)?.holder;
  const holder = owner();
  if (chargedHolder !== undefined && holder !== chargedHolder) return false;
  if (typeof holder !== 'string' || !lock.held() || !exited(directory, lock, holder)) return false;
  if (wire.ready() !== true || agent.retainsPaymentClaim(request.jobId, body) !== true) return false;
  // Carry this attempt and holder through the charge. Under the operation mutex, repeat
  // the exit proof while the lease is live. Once it ends, reserve() applies the journal rule.
  if (!inspection) {
    if (owner() !== holder || !lock.held()) return false;
    return () => checkPaymentEnd(wire, agent, request, body, view, holder);
  }
  const published = endAttempt(journalDirectory, operationId, attempt, () => {
    const current = inspectWireOperation(wire.journal, request);
    return current.state === 'pending' && current.attempt === attempt && current.leaseUntil === leaseUntil &&
      current.binding === binding && current.requestHash === requestHash && owner() === holder && exited(directory, lock, holder) && lock.held() === true;
  });
  if (!published) return false;
  const saved = inspectWireOperation(wire.journal, request);
  return saved.state === 'ended' && saved.attempt === attempt && saved.requestHash === requestHash && saved.binding === binding;
}
