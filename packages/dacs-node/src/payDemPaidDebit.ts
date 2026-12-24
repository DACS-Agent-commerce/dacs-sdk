import type { DemosTransferObservation, PayDemPreparedTransfer } from "@kynesyslabs/dacs";

const OS_INTEGER_RE = /^(?:0|[1-9][0-9]*)$/;

/**
 * The network fee of an included payment, in OS: the total debit that the executed transaction shows, or
 * else the one saved with the prepared transfer, minus the amount. `undefined` when neither names a debit,
 * `null` when the debit is malformed, below the amount or above the authorised maximum.
 */
export function payDemNetworkFeeOs(
  observation: Readonly<Extract<DemosTransferObservation, { status: "included" }>>,
  prepared: Readonly<PayDemPreparedTransfer>,
  payment: Readonly<{ amountOs: string; maxTotalDebitOs: string }>,
): string | null | undefined {
  const totalDebitOs = observation.totalDebitOs ?? prepared.confirmedTotalDebitOs;
  if (totalDebitOs === undefined) return undefined;
  if (!OS_INTEGER_RE.test(totalDebitOs)) return null;
  const feeOs = BigInt(totalDebitOs) - BigInt(payment.amountOs);
  return feeOs < 0n || BigInt(totalDebitOs) > BigInt(payment.maxTotalDebitOs) ? null : feeOs.toString();
}
