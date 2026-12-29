/**
 * Storage-write denomination and fee checks for DemosAdapter.
 *
 * Readback helpers for historical transactions stay in DemosAdapter; every write
 * signing path requires `forks.osDenomination.activated === true` and canonical
 * decimal OS text for amounts, fees and balance edits.
 */
import {
  assertDemosSignedTransactionMatchesNetwork,
  readActiveDemosNetworkInfo,
} from "../crypto/demosTransactionSignature.js";
import { SubstrateError } from "../errors.js";
import { isRecord } from "../internal/isRecord.js";
import {
  assertPresentOsTextFields,
  isCanonicalOsText,
  readOsActiveNetworkInfo,
  type DemosNodeCall,
} from "../internal/osDenomination.js";
import { earlierDebitsOs } from "./demosEarlierDebits.js";
import type { DemosWriteJournalSnapshot } from "./demosWriteJournal.js";

export const DEMOS_OS_PER_DEM = 1_000_000_000n;
/** A record costs 1 DEM for each started chunk of its JSON, and 1 DEM of gas. */
const STORAGE_FEE_CHUNK_BYTES = 10_240;
const GAS_DEM = 1n;

export interface DemosWriteFundsReader {
  getAddress(): string;
  getAddressInfo(address: string): Promise<unknown>;
  nodeCall(message: string, args: Record<string, unknown>): Promise<unknown>;
}

function demosOsFeeComponent(value: unknown): bigint | undefined {
  return isCanonicalOsText(value) ? BigInt(value) : undefined;
}

/** Parses a write-path transaction_fee object whose components are canonical decimal OS text. */
export function demosOsTransactionFee(value: unknown): bigint | undefined {
  if (!isRecord(value)) return undefined;
  const network = demosOsFeeComponent(value.network_fee);
  const rpc = demosOsFeeComponent(value.rpc_fee);
  const additional = demosOsFeeComponent(value.additional_fee);
  return network === undefined || rpc === undefined || additional === undefined
    ? undefined
    : network + rpc + additional;
}

/** Parses the authoritative OS fee carried by a node confirmation validity envelope. */
export function demosOsValidityFee(value: unknown): bigint | undefined {
  const data = isRecord(value) && isRecord(value.response) && isRecord(value.response.data)
    ? value.response.data
    : undefined;
  if (data === undefined) return undefined;
  if (data.gas_operation !== null && data.gas_operation !== undefined) {
    if (!isRecord(data.gas_operation) || data.gas_operation.fees === null || data.gas_operation.fees === undefined) {
      return undefined;
    }
    return demosOsTransactionFee(data.gas_operation.fees);
  }
  return isRecord(data.transaction) && isRecord(data.transaction.content)
    ? demosOsTransactionFee(data.transaction.content.transaction_fee)
    : undefined;
}

function feeDem(parameters: unknown, name: "networkFee" | "rpcFee"): bigint {
  const fee = isRecord(parameters) ? parameters[name] : undefined;
  if (typeof fee !== "number" || !Number.isSafeInteger(fee) || fee < 0) {
    throw new SubstrateError(`the node gave no readable ${name}`);
  }
  return BigInt(fee);
}

/**
 * Confirms `forks.osDenomination.activated === true` before signing and reads the
 * wallet's OS balance and record cost using that same active denomination answer.
 * `earlierOs` is what the writes kept in `journal` still take from that balance.
 */
export async function readDemosWriteFunds(
  demos: DemosWriteFundsReader,
  data: Record<string, unknown>,
  journal: Pick<DemosWriteJournalSnapshot, "chainIdentity" | "records">,
): Promise<{ balanceOs: bigint; costOs: bigint; earlierOs: bigint }> {
  await readActiveDemosNetworkInfo((message, args) => demos.nodeCall(message, args));
  const [account, parameters] = await Promise.all([
    demos.getAddressInfo(demos.getAddress()),
    demos.nodeCall("getNetworkParameters", {}),
  ]);
  const balance = isRecord(account) ? account.balance : undefined;
  if (typeof balance !== "bigint" || balance < 0n) {
    throw new SubstrateError("the node gave no readable balance");
  }
  const gasOs = GAS_DEM * DEMOS_OS_PER_DEM;
  const feesOs = (feeDem(parameters, "networkFee") + feeDem(parameters, "rpcFee")) * DEMOS_OS_PER_DEM;
  const storageOs = (record: Record<string, unknown>): bigint => {
    const chunks = Math.ceil(Buffer.byteLength(JSON.stringify(record), "utf8") / STORAGE_FEE_CHUNK_BYTES);
    return BigInt(chunks) * DEMOS_OS_PER_DEM;
  };
  return {
    balanceOs: balance,
    costOs: storageOs(data) + gasOs + feesOs,
    earlierOs: earlierDebitsOs(account, journal.records, journal.chainIdentity, {
      gasOs, feesOs, storageOs, transactionFeeOs: demosOsTransactionFee,
    }),
  };
}

/**
 * Verifies after signing and before journaling/confirming that any present signed
 * amount, fee or balance edit uses canonical OS text, that `osDenomination` is
 * still active, and that any configured fee ceilings are satisfied.
 */
export async function verifyDemosSignedWriteOs(
  signed: unknown,
  readActiveNetworkInfo: () => Promise<unknown>,
  ceilings: readonly bigint[],
  sender: string,
): Promise<{ feeOs?: bigint; problem?: string }> {
  const content = isRecord(signed) ? signed.content : undefined;
  assertPresentOsTextFields(content);
  const networkInfo = await readActiveNetworkInfo();
  const hash = isRecord(signed) && typeof signed.hash === "string" ? signed.hash : "";
  const signature = isRecord(signed) ? signed.signature : undefined;
  assertDemosSignedTransactionMatchesNetwork(networkInfo, sender, hash, signature);
  if (ceilings.length === 0) return {};
  const fee = isRecord(content) ? content.transaction_fee : undefined;
  const feeOs = demosOsTransactionFee(fee);
  if (feeOs === undefined) {
    return {
      problem: "Demos signed transaction shows no readable fee to check against its ceiling; the node was given nothing",
    };
  }
  if (ceilings.some((ceiling) => feeOs > ceiling)) {
    return {
      problem: `Demos signed transaction fee ${feeOs} OS exceeds its ceiling; the node was given nothing`,
    };
  }
  return { feeOs };
}

/**
 * Verifies that confirmed write fees use active OS text denomination and stay
 * within `maximumFeeOs` when a cap or confirmed fee is required.
 */
export async function assertDemosConfirmedWriteFee(
  validity: unknown,
  nodeCall: DemosNodeCall,
  maximumFeeOs: bigint | undefined,
  requireConfirmedFee: boolean,
): Promise<bigint | undefined> {
  if (maximumFeeOs === undefined && !requireConfirmedFee) return undefined;
  await readOsActiveNetworkInfo(nodeCall, { stage: "after-confirm" });
  const confirmedFeeOs = demosOsValidityFee(validity);
  if (confirmedFeeOs === undefined) {
    throw new SubstrateError(
      "Demos fee ceiling requires authoritative confirmed transaction fees",
    );
  }
  if (maximumFeeOs !== undefined && confirmedFeeOs > maximumFeeOs) {
    throw new SubstrateError(
      "Demos confirmed transaction fee exceeds maximumFeeOs",
    );
  }
  return confirmedFeeOs;
}
