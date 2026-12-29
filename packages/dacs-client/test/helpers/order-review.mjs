import { createPaidOrderCheck } from '../../src/dacs/open-paid-orders.mjs';

// For seeded purchases that do not go through prepare, read the rows the buyer reviews.
export function ordersForReview({ db, ops, accountId }, id) {
  return createPaidOrderCheck({ db, ops }).list(ops.get(accountId, id));
}
