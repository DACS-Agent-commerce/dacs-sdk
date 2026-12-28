const APPROVED_NETWORK_INFO = {
  forks: {
    osDenomination: { activationHeight: 0, activated: true, currentHeight: 198175 },
    signatureDomain: { activationHeight: null, activated: false, currentHeight: 198175 },
  },
  chainId: 1,
};

/**
 * Gives the client of a test adapter a wallet that can pay for its records: 1,000 DEM, on a network
 * that counts in OS and asks no extra fees. Call it once the client's own `nodeCall` answers are set.
 * Those keep answering, and counting, every other node call.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function fundDemosWallet(raw: any): void {
  raw.getAddressInfo = async () => ({ balance: 1_000_000_000_000n, nonce: 0 });
  raw.getNetworkInfo = async () => APPROVED_NETWORK_INFO;
  raw.nodeCall = new Proxy(raw.nodeCall, {
    apply: (answers, client, args) => {
      if (args[0] === "getNetworkParameters") return Promise.resolve({ networkFee: 0, rpcFee: 0 });
      if (args[0] === "getNetworkInfo") return Promise.resolve(raw.getNetworkInfo());
      return Reflect.apply(answers, client, args);
    },
  });
}
