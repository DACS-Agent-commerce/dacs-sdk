// The durable wallet journal handles this copy of the package opened. A reader that decides what was sent takes its
// history only from such a handle, so a stand-in cannot answer an empty history or a lock that holds nothing.
const registrations = new WeakMap();
const handles = new WeakMap();
const walletBindings = new WeakMap();
/** Original holder, holderState, peers and usage for each durable journal handle. */
export const journalHolders = new WeakMap();
export const journalDomains = new WeakMap();
export const domainReaders = new WeakMap();
export const noteDomain = (domains, identity, id) => domains.set(identity, domains.has(identity) && domains.get(identity) !== id ? null : id);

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

/** registerDurableJournal(journal, {maxKeyBytes, walletEntries}) records a handle openDurableWalletJournal returned, with its key limit and its own lane and read methods. Returns undefined. */
export function registerDurableJournal(journal, { maxKeyBytes, walletEntries, replacePayment }) {
  handles.set(journal.withWalletLock, journal);
  handles.set(journal.entries, journal);
  registrations.set(journal, Object.freeze({ journalId: journal.journalId, maxKeyBytes, walletEntries, replacePayment, entries: journal.entries, withOwnedOrAcquiredLane: journal.withOwnedOrAcquiredLane }));
}

/** registeredJournal(candidate) returns the frozen {journalId, maxKeyBytes, walletEntries, replacePayment, entries, withOwnedOrAcquiredLane} of a registered handle whose two methods are still its own, else undefined. It never throws. */
export function registeredJournal(candidate) {
  const registration = registrations.get(candidate);
  if (!registration || candidate.entries !== registration.entries || candidate.withOwnedOrAcquiredLane !== registration.withOwnedOrAcquiredLane) return undefined;
  return registration;
}

// A view can forward either method. Two connections to one file share a
// number lock. Copies of the file keep their journal ID but have distinct locks.
const local = new WeakMap();
let next = 0;
function lockOrder(store) {
  const handle = handles.get(store.withWalletLock) ?? handles.get(store.entries);
  const identity = journalHolders.get(store) ?? journalHolders.get(handle);
  if (identity) return identity.holder.file;
  // In-memory journals share locks only within this process.
  if (!local.has(store)) local.set(store, ++next);
  return 'local/' + local.get(store);
}

// Read the request journal first. Acquire both number locks in file order.
export function createJournals(rowStore, transport = rowStore) {
  const row = rowStore === transport ? null : lockOrder(rowStore), source = rowStore === transport ? null : lockOrder(transport);
  const stores = row === source ? [rowStore] : [rowStore, transport];
  function withLock(key, work) {
    if (row === source) return rowStore.withWalletLock(key, work);
    const [first, second] = row < source ? stores : [transport, rowStore];
    return first.withWalletLock(key, () => second.withWalletLock(key, work));
  }
  return { stores, withLock };
}
