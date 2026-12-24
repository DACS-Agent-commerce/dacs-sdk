/** What a storage record costs the wallet that signs it, and what the wallet holds. */
import { SubstrateError } from "../errors.js";
import { isRecord } from "../internal/isRecord.js";

export const DEMOS_OS_PER_DEM = 1_000_000_000n;
/** A record costs 1 DEM for each started chunk of its JSON, and 1 DEM of gas. */
const STORAGE_FEE_CHUNK_BYTES = 10_240;
const GAS_DEM = 1n;

/** The node calls a balance check makes. */
interface DemosBalanceReader {
  getAddress(): string;
  getAddressInfo(address: string): Promise<unknown>;
  getNetworkInfo(): Promise<unknown>;
  nodeCall(message: string, args: Record<string, unknown>): Promise<unknown>;
}

/** Whether the network counts in OS. Undefined when its answer does not say. */
export function demosOsDenominationActivated(networkInfo: unknown): boolean | undefined {
  return isRecord(networkInfo) && isRecord(networkInfo.forks) &&
      isRecord(networkInfo.forks.osDenomination) &&
      typeof networkInfo.forks.osDenomination.activated === "boolean"
    ? networkInfo.forks.osDenomination.activated : undefined;
}

/** A fee the node asks for each transaction, in whole DEM. */
function feeDem(parameters: unknown, name: "networkFee" | "rpcFee"): bigint {
  const fee = isRecord(parameters) ? parameters[name] : undefined;
  if (typeof fee !== "number" || !Number.isSafeInteger(fee) || fee < 0) {
    throw new SubstrateError(`the node gave no readable ${name}`);
  }
  return BigInt(fee);
}

/**
 * Reads the balance of the client's wallet and what a storage record with
 * `data` costs it: storage, gas, network fee and RPC fee. Both are in OS.
 * Throws when an answer is missing or cannot be read; it never assumes a value.
 */
export async function readDemosRecordFunds(
  demos: DemosBalanceReader,
  data: Record<string, unknown>,
): Promise<{ balanceOs: bigint; costOs: bigint }> {
  const [account, network, parameters] = await Promise.all([
    demos.getAddressInfo(demos.getAddress()),
    demos.getNetworkInfo(),
    demos.nodeCall("getNetworkParameters", {}),
  ]);
  const balance = isRecord(account) ? account.balance : undefined;
  if (typeof balance !== "bigint" || balance < 0n) {
    throw new SubstrateError("the node gave no readable balance");
  }
  const inOs = demosOsDenominationActivated(network);
  if (inOs === undefined) {
    throw new SubstrateError("the node did not say in which unit it counts");
  }
  const chunks = Math.ceil(Buffer.byteLength(JSON.stringify(data), "utf8") / STORAGE_FEE_CHUNK_BYTES);
  const costDem = BigInt(chunks) + GAS_DEM +
    feeDem(parameters, "networkFee") + feeDem(parameters, "rpcFee");
  return {
    balanceOs: inOs ? balance : balance * DEMOS_OS_PER_DEM,
    costOs: costDem * DEMOS_OS_PER_DEM,
  };
}
