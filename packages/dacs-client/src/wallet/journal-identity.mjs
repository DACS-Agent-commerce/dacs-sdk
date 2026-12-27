// The durable wallet journal handles this copy of the package opened. A reader that decides what was sent takes its
// history only from such a handle, so a stand-in cannot answer an empty history or a lock that holds nothing.
const registrations = new WeakMap();
const walletBindings = new WeakMap();
/** The `{ holder, holderState(saved) }` of each such handle: the handle as a purchase saves it, and what became of a saved one. */
export const journalHolders = new WeakMap();

// Only the wallet that established the connection can associate it with its durable history.
export function registerWalletBinding(binding, journal, buyer) {
  if (registeredJournal(journal)) walletBindings.set(binding, { journal, buyer });
}

// The live ties of a host's own sessions, by connection owner: buyer claim -> the tie's handle.
const ownerTies = new WeakMap();

/**
 * Ties `binding` to the open durable `journal` and `buyer` on the connection of `owner`, by the rule the Node wallet session uses. Returns
 * the tie's frozen `{release()}`, or the code of a refusal with nothing registered. The caller has checked the owner, the binding and the buyer.
 */
export function tieWalletBinding({ owner, binding, journal, buyer }) {
  if (!registeredJournal(journal)) return 'buyer_tie_journal_unknown';
  const { holder, holderState } = journalHolders.get(journal), ties = ownerTies.get(owner) ?? new Map();
  if (holderState(holder) === 'ended') return 'buyer_tie_journal_closed';
  if (walletBindings.has(binding)) return 'buyer_tie_binding_tied';
  if (ties.has(buyer)) return 'buyer_tie_buyer_tied';
  // Only this very handle ends the tie, once; a later tie of the same buyer or binding has its own.
  const tie = Object.freeze({ release() {
    if (ties.get(buyer) !== tie) return;
    ties.delete(buyer);
    walletBindings.delete(binding);
  } });
  ownerTies.set(owner, ties.set(buyer, tie));
  registerWalletBinding(binding, journal, buyer);
  return tie;
}

export function boundJournalId(binding, journal, buyer) {
  const wallet = walletBindings.get(binding);
  return wallet && wallet.journal === journal && wallet.buyer === buyer ? journal.journalId : null;
}

/** registerDurableJournal(journal, {maxKeyBytes}) records a handle openDurableWalletJournal returned, with its key limit and its own lane and read methods. Returns undefined. */
export function registerDurableJournal(journal, { maxKeyBytes }) {
  registrations.set(journal, Object.freeze({ maxKeyBytes, entries: journal.entries, withOwnedOrAcquiredLane: journal.withOwnedOrAcquiredLane }));
}

/** registeredJournal(candidate) returns the frozen {maxKeyBytes, entries, withOwnedOrAcquiredLane} of a registered handle whose two methods are still its own, else undefined. It never throws. */
export function registeredJournal(candidate) {
  const registration = registrations.get(candidate);
  if (!registration || candidate.entries !== registration.entries || candidate.withOwnedOrAcquiredLane !== registration.withOwnedOrAcquiredLane) return undefined;
  return registration;
}
