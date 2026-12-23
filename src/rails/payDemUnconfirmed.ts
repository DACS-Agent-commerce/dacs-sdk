/** Buyer guidance for a sent DEM transfer that remains unconfirmed past its order's deadline. */
export const PAY_DEM_UNCONFIRMED_AFTER_DEADLINE = Object.freeze({
  code: "pay-dem-unconfirmed-after-deadline",
  message: "Your payment was sent but can't be confirmed yet. Don't pay again. Your wallet stays locked. " +
    "Check again with this transaction hash.",
} as const);
