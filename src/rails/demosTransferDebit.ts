/** What an executed native DEM send debits its payer, read from the transaction's own edits. */

const OS_PER_DEM = 1_000_000_000n;

/** @internal Lower-case 64 hex of a Demos account with or without `0x`; null for anything else. */
export function normalizedDemosAccount(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = value.trim().match(/^(?:0[xX])?([0-9a-fA-F]{64})$/);
  return match?.[1]?.toLowerCase() ?? null;
}

/** @internal A wire amount in OS: a decimal string after the denomination fork, a DEM number before it. */
export function confirmedWireAmountOs(value: unknown, postFork: boolean): bigint | null {
  if (postFork) {
    return typeof value === "string" && /^(?:0|[1-9][0-9]*)$/.test(value)
      ? BigInt(value)
      : null;
  }
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? BigInt(value) * OS_PER_DEM
    : null;
}

/**
 * @internal What the chain debits the payer for a confirmed native send, in OS: the sum
 * of the payer's balance removals in the transaction's execution edits
 * (`content.gcr_edits`). The record's `transaction_fee` is the declared fee and
 * is not what executes: a node2 record declares `network_fee` + `rpc_fee`
 * (2 DEM) while its edits remove the amount and a 1 DEM gas burn
 * (test/fixtures/demos-node2-records.json). An edit other than a balance or
 * nonce edit, a rollback, a nonce edit for another account, a balance edit for
 * any third-party account, a credit to the payer, a payee balance edit other
 * than the single exact amount credit, a malformed account or amount, or edits
 * without at least one removal of exactly the amount from the payer and one
 * credit of exactly the amount to the payee give null.
 */
export function confirmedEditDebitOs(
  transaction: Record<string, unknown>,
  input: Readonly<{ payer: string; payee: string; amountOs: bigint; postFork: boolean }>,
): bigint | null {
  const content = transaction.content;
  if (content === null || typeof content !== "object" || Array.isArray(content)) return null;
  const edits = (content as Record<string, unknown>).gcr_edits;
  if (!Array.isArray(edits)) return null;
  const payer = normalizedDemosAccount(input.payer);
  const payee = normalizedDemosAccount(input.payee);
  if (payer === null || payee === null || payer === payee) return null;
  let debitOs = 0n;
  let amountRemoved = 0;
  let amountCredited = 0;
  for (const edit of edits) {
    if (edit === null || typeof edit !== "object" || Array.isArray(edit)) return null;
    const entry = edit as Record<string, unknown>;
    if (entry.type === "nonce") {
      if (normalizedDemosAccount(entry.account) !== payer) return null;
      continue;
    }
    if (entry.type !== "balance" || entry.isRollback !== false) return null;
    const account = normalizedDemosAccount(entry.account);
    const amountOs = confirmedWireAmountOs(entry.amount, input.postFork);
    if (account === null || amountOs === null) return null;
    if (account === payer) {
      if (entry.operation !== "remove") return null;
      debitOs += amountOs;
      if (amountOs === input.amountOs) amountRemoved += 1;
    } else if (entry.operation === "add" && account === payee && amountOs === input.amountOs) {
      amountCredited += 1;
    } else {
      return null;
    }
  }
  return amountRemoved >= 1 && amountCredited === 1 && debitOs >= input.amountOs
    ? debitOs
    : null;
}
