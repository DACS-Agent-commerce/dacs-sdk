// The one rule for which wire journal entries hold accounting, shared by host startup and the doctor's store report.

/** Matches a wire journal entry name that holds a reservation: a nonce-key (`k-`) or operation (`o-`) file. */
export const JOURNAL_ACCOUNTING_FILE = /^[ko]-/;
