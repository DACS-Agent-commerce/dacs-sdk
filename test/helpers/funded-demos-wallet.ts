/**
 * Gives the client of a test adapter a wallet that can pay for its records: 1,000 DEM, on a network
 * that counts in OS and asks no extra fees. Call it once the client's own `nodeCall` answers are set.
 * Those keep answering, and counting, every other node call.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function fundDemosWallet(raw: any): void {
  raw.getAddressInfo = async () => ({ balance: 1_000_000_000_000n });
  raw.getNetworkInfo = async () => ({ forks: { osDenomination: { activated: true } } });
  raw.nodeCall = new Proxy(raw.nodeCall, {
    apply: (answers, client, args) => args[0] === "getNetworkParameters"
      ? Promise.resolve({ networkFee: 0, rpcFee: 0 })
      : Reflect.apply(answers, client, args),
  });
}
