// A scripted node's getNetworkInfo answer: the signature domain fork inactive, or active for `chainId` from `activationHeight` on.
export const networkInfo = (active = false, chainId = 1, activationHeight = 0) => ({
  forks: { osDenomination: { activated: true }, signatureDomain: { activated: active, activationHeight: active ? activationHeight : null, currentHeight: 3 } },
  chainId,
});
