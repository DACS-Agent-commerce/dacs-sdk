// A retained intent that provably signed nothing (see signedNothing) reads as
// a proven absence, so callers publish it again, which asks the wallet again;
// a 'closing' row with a signed CREATE reads as plain absence.
export const NO_INTENT_ABSENT='no seller-owned demo CREATE intent';
export const UNSIGNED_ABSENT='No signed transaction is retained for this CREATE, so publishing it asks again.';
export const CLOSING_ABSENT='A shutdown interrupted this CREATE.';
export const CLOSING_UNSIGNED=CLOSING_ABSENT+' '+UNSIGNED_ABSENT;
