// Links a session wallet's request to the sign line that authorizes it, so the ledger holds a synced "wallet asked" line before the
// wallet's key is called. The key signs before the wallet saves anything of its own, so that line, not the wallet's history, is
// what tells a request the key may have signed from one it was never asked about.
import { currentCreateOperation } from './create-operation.mjs';

const asks = new WeakMap();
// The sign lines this process wrote for announced requests: while it runs, its own open lines are its own business.
const written = new Set();

const refuseSecondSave = () => { throw new Error('the wallet-asked line of this request was already tried; nothing was signed'); };

/**
 * Says that the wallet will call `recordWalletAsk(request)` before its key signs `request`. Called before the approval is asked. Called
 * again after the wallet's request has ended, it hands the line over that is linked to `request`: this process works on it no more.
 */
export function announceWalletAsk(request) {
  written.delete(asks.get(request)?.reservationId);
  asks.set(request, { save: null });
}

/** Returns the id of the current operation when the wallet announced `request`, else null: such a request's sign line names no operation. */
export const announcedOperation = (request) => (asks.has(request) ? currentCreateOperation()?.operationId ?? null : null);

/**
 * Links `request` to its sign line `reservationId`; `save({ nonce, referenceBlock })` appends the line's synced wallet-asked line and
 * returns the numbers it names, or null when it names none; or it throws.
 */
export function linkSignLine(request, reservationId, save) {
  asks.set(request, { reservationId, save });
  written.add(reservationId);
}

/**
 * Saves the wallet-asked line of `request`, once, when a sign line is linked to it. `signing` is the account number and the reference
 * block of the transaction the key is asked for, which the line names. Synchronous, so nothing runs between the saved line and the
 * key. Returns whether the line is saved: false when no sign line is linked, which the caller accepts only for a write that has none (a
 * Listing, and every write in manual mode). Throws when it cannot be saved, or names another transaction: the key must then not be called.
 */
export function recordWalletAsk(request, signing = {}) {
  const ask = asks.get(request);
  if (ask?.named && (signing.nonce !== ask.named.nonce || signing.referenceBlock !== ask.named.referenceBlock)) {
    throw new Error('the wallet-asked line of this request names another transaction; nothing was signed');
  }
  if (!ask?.save) return ask?.named !== undefined;
  const { save } = ask;
  // A save that failed may have left its line, so it is never tried twice.
  ask.save = refuseSecondSave;
  ask.named = save(signing);
  ask.save = null;
  return true;
}

/** Whether this process wrote the sign line `reservationId` for an announced request. */
export const signLineOfThisProcess = (reservationId) => written.has(reservationId);
