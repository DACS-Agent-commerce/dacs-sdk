import { AsyncLocalStorage } from 'node:async_hooks';
import { isHostStopRefusal } from '../host-stop.mjs';
import { isPurchaseStoreFailure, purchaseStoreFailure } from './purchase-store-failure.mjs';

// Only the buyer's close uses the purchase store's error contract for wallet journal I/O.
const closing = new AsyncLocalStorage();
export const duringPaymentClose = (enabled, run) => enabled ? closing.run(true, run) : run();
const refused = error => isHostStopRefusal(error) || error?.code === 'profile_not_admitted';

async function checked(run, declined) {
  try { return await run(); }
  catch (cause) {
    if (declined?.(cause) || refused(cause)) throw cause;
    throw purchaseStoreFailure(cause);
  }
}

export const paymentJournalCall = (run) => closing.getStore() ? checked(run) : run();

// Use this view for the transfer rows and dispatch history. The source itself performs the node reads.
export function paymentJournalReader(source) {
  if (!closing.getStore()) return source;
  return { pins: source.pins, journal: { entries: () => checked(() => source.journal.entries()) } };
}

// Mark failures acquiring or releasing the lock. A busy or reentrant lock keeps the payment held.
// The work inside the lock keeps its own result, including a failed node read.
export function paymentJournalLock(journal, key, work) {
  if (!closing.getStore()) return journal.withWalletLock(key, work);
  let refusal;
  return checked(() => journal.withWalletLock(key, async (...args) => {
    try { return await work(...args); }
    catch (error) { refusal = { error }; throw error; }
  }), cause => (refusal && Object.is(cause, refusal.error)) || ['journal-busy', 'journal-reentrant'].includes(cause?.code));
}

// A recovery error can carry a journal failure or refusal directly or through dispatch history.
// A kept-payment check rethrows any remaining doubt so it cannot count as proof.
export function paymentRecoveryDoubt(error) {
  if (isPurchaseStoreFailure(error) || error?.code !== 'payment_recovery_uncertain') throw error;
  if (closing.getStore()) {
    const fault = [error.cause, error.cause?.cause].find(cause => isPurchaseStoreFailure(cause) || refused(cause));
    if (fault) throw fault;
  }
  return { doubt: error.details };
}
