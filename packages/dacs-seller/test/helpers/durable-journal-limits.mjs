// Unshipped test helper: the client's durable wallet journal, opened with the row and byte limits a test sets, so a journal's
// limit is reached after a few real records. Everything else about the journal is the client's own module.
import { openDurableWalletJournal as openJournal } from '../../../dacs-client/src/wallet/durable-journal.mjs';

export * from '../../../dacs-client/src/wallet/durable-journal.mjs';

const limits = {};

/** Sets the limits (`{ maxRecords, maxTotalBytes }`) of every journal opened from now on; a missing one is the journal's own default. */
export function setJournalLimits({ maxRecords, maxTotalBytes } = {}) {
  for (const [name, value] of Object.entries({ maxRecords, maxTotalBytes })) {
    if (value === undefined) delete limits[name];
    else limits[name] = value;
  }
}

/** The client's openDurableWalletJournal with the limits a test set. */
export const openDurableWalletJournal = (options) => openJournal({ ...options, ...limits });
