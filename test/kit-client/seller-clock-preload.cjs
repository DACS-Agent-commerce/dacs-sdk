// Unshipped preload for the installed seller child: pins Date.now() to the fixture chain's time, so the retained Listing's
// signed validity window and the fixture deployment record are current for the child. It changes nothing else.
const now = Number(process.env.DACS_SELLER_TEST_NOW_MS);
if (!Number.isSafeInteger(now) || now <= 0) throw new TypeError('DACS_SELLER_TEST_NOW_MS must be a positive decimal count of milliseconds');
Date.now = () => now;
