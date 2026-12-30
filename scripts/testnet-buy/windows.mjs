/** TOKEN_WINDOW_MS bounds every token-authenticated call: 14 minutes from the monotonic reading before `prepare`. */
export const TOKEN_WINDOW_MS = 840_000;

/** COMMIT_WAIT_DEADLINE_MS bounds waiting for the seller's commitment: 5 minutes, capped by the token window. */
export const COMMIT_WAIT_DEADLINE_MS = 300_000;
