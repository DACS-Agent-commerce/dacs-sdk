// Preloaded with --import into a test child: pins Date.now() to DACS_SELLER_TEST_NOW_MS, a decimal count of milliseconds,
// so the packaged deployment record is read at a chosen instant instead of the wall clock. Never shipped.
const text = process.env.DACS_SELLER_TEST_NOW_MS;
const now = /^(?:0|[1-9][0-9]*)$/.test(text ?? '') ? Number(text) : Number.NaN;
if (!Number.isSafeInteger(now)) throw new TypeError('DACS_SELLER_TEST_NOW_MS must be a decimal safe integer count of milliseconds');
Date.now = () => now;
