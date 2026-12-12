// What `doctor`'s checks share: the result record each returns and the report renders, and the certificate renewal margin
// that both the local and the served certificate checks apply.

/** Days before a certificate's end at which doctor fails it as near expiry: 30 days left fails, 31 passes. */
export const CERT_RENEWAL_MARGIN_DAYS = 30;
const DAY_MS = 86_400_000;

/** The whole days from `nowMs` to `validToMs`, rounded down; negative once the certificate has ended. */
export const certificateDaysLeft = (validToMs, nowMs) => Math.floor((validToMs - nowMs) / DAY_MS);

/**
 * Returns the frozen result `{ name, status, code?, detail?, evidence? }` of one check: `status` is PASS, FAIL,
 * NOT-APPLICABLE-YET or NOT-RUN, and an undefined `code`, `detail` or `evidence` is left out. `evidence` is frozen too.
 */
export const checkResult = (name, status, code, detail, evidence) => Object.freeze({ name, status, ...(code === undefined ? {} : { code }),
  ...(detail === undefined ? {} : { detail }), ...(evidence === undefined ? {} : { evidence: Object.freeze(evidence) }) });

/** The result of a check that failed with `code`, and `detail` and `evidence` when given. */
export const failedCheck = (name, code, detail, evidence) => checkResult(name, 'FAIL', code, detail, evidence);
