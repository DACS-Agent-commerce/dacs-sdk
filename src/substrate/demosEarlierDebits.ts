import { SubstrateError } from "../errors.js";
import { isRecord } from "../internal/isRecord.js";
import { hasWriteFailureProof } from "./demosWriteFailure.js";
import type { DemosWriteJournalRecord } from "./demosWriteJournal.js";
import { storageWriteAccountNonce } from "./storageWriteFate.js";

/** What one write costs, in OS. */
export interface DemosWriteCosts {
  readonly gasOs: bigint;
  /** Current network and RPC fees. */
  readonly feesOs: bigint;
  storageOs(data: Record<string, unknown>): bigint;
  transactionFeeOs(value: unknown): bigint | undefined;
}

function unreadable(record: DemosWriteJournalRecord, field: string, cause?: unknown): SubstrateError {
  return new SubstrateError(
    `the ${field} of write ${record.writeId} cannot be read. ` +
    `Wait for the account number returned with the balance to reach ${record.nonce} before retrying`,
    { cause },
  );
}

function debitOs(record: DemosWriteJournalRecord, costs: DemosWriteCosts): bigint {
  const transfer = record.kind === "native-transfer" ? record.transfer : undefined;
  if (transfer?.maxTotalDebitOs !== undefined) return BigInt(transfer.maxTotalDebitOs);

  // Gas is a separate balance edit. The signed fee covers network, RPC and additional fees.
  let feeOs = costs.feesOs;
  const reservedOs = BigInt(record.feeBudget?.reservedFeeOs ?? 0);
  if (reservedOs > feeOs) feeOs = reservedOs;
  if (transfer && record.signedTransaction === undefined) return BigInt(transfer.amountOs) + costs.gasOs + feeOs;

  let signed: unknown;
  try {
    signed = JSON.parse(record.signedTransaction ?? "null");
  } catch (cause) {
    throw unreadable(record, "signed transaction", cause);
  }
  const content = isRecord(signed) && isRecord(signed.content) ? signed.content : undefined;
  const signedOs = costs.transactionFeeOs(content?.transaction_fee);
  if (signedOs === undefined) {
    // Today's prices do not cap a fee from an earlier signing or confirmation.
    throw unreadable(record, "signed fee");
  }
  if (signedOs > feeOs) feeOs = signedOs;
  if (transfer) return BigInt(transfer.amountOs) + costs.gasOs + feeOs;

  const payload: unknown = Array.isArray(content?.data) ? content.data[1] : undefined;
  if (!isRecord(payload) || !isRecord(payload.data)) {
    throw unreadable(record, "storage cost");
  }
  return costs.storageOs(payload.data) + costs.gasOs + feeOs;
}

/**
 * Count writes above the account number returned with the balance, except those
 * with saved proof that they cannot execute. A record adds its highest known
 * transaction fee to storage and gas. A transfer uses its authorised maximum
 * or, without one, its amount plus gas and the highest known fee.
 */
export function earlierDebitsOs(
  account: unknown,
  records: readonly DemosWriteJournalRecord[],
  chainIdentity: string,
  costs: DemosWriteCosts,
): bigint {
  const reported = isRecord(account) ? account.nonce : undefined;
  const number = storageWriteAccountNonce(reported);
  if (number === null) {
    if (reported === undefined && records.every((record) =>
      storageWriteAccountNonce(record.nonce) !== null && hasWriteFailureProof(record, chainIdentity))) return 0n;
    throw new SubstrateError("wait for a balance reply with a readable account number (nonce) before retrying");
  }
  let total = 0n;
  for (const record of records) {
    const nonce = storageWriteAccountNonce(record.nonce);
    if (nonce === null) throw new SubstrateError(`write ${record.writeId} has no readable number (nonce)`);
    if (nonce <= number || hasWriteFailureProof(record, chainIdentity)) continue;
    try {
      total += debitOs(record, costs);
    } catch (cause) {
      if (cause instanceof SubstrateError) throw cause;
      throw unreadable(record, "cost", cause);
    }
  }
  return total;
}
