import { payDemSigner } from "../../../../test/support/payDemSigner.js";
import {
  CONFIRMED_AMOUNT, CONFIRMED_BLOCK, CONFIRMED_FEE, CONFIRMED_NONCE, DEMOS_PAYEE,
} from "./walletSpendDemosNode.js";

/** A separate test wallet for transfers with their own nonce or balance edits. */
export function signedDebit(owner = payDemSigner(), nonce = CONFIRMED_NONCE, fee = true, rollback = false) {
  const from = `0x${owner.address}`, to = `0x${DEMOS_PAYEE}`;
  const debit = { type: "balance", operation: "remove", isRollback: false, account: from };
  const tx = owner.payment({
    type: "native", from, from_ed25519_address: from, to, amount: CONFIRMED_AMOUNT, nonce,
    data: ["native", { nativeOperation: "send", args: [to, CONFIRMED_AMOUNT] }],
    gcr_edits: [
      { ...debit, amount: CONFIRMED_AMOUNT },
      { ...debit, operation: "add", account: to, amount: CONFIRMED_AMOUNT },
      ...(fee ? [{ ...debit, amount: CONFIRMED_FEE, isRollback: rollback }] : []),
      { type: "nonce", operation: "add", isRollback: false, account: from, amount: 1 },
    ],
  });
  return { ...tx, status: "confirmed", blockNumber: CONFIRMED_BLOCK };
}
