import { rc35NetworkInfo } from '../../../../test/helpers/rc35-node-answer.mjs';

// A scripted node's getNetworkInfo answer: the signature domain fork inactive, or active for `chainId` from `activationHeight` on.
export const networkInfo = (active = false, chainId = 1, activationHeight = 0) => ({
  forks: { osDenomination: { activated: true }, signatureDomain: { activated: active, activationHeight: active ? activationHeight : null, currentHeight: 3 } },
  chainId,
});
// The answer of the real 1.0.0-rc.35, whose forks are active from block 0: a failed transaction uses its number, and a hash that stands in a
// confirmed block is never applied again.
export const releaseNetworkInfo = (active = false, chainId = 1, activationHeight = 0) =>
  rc35NetworkInfo({ currentHeight: 3, chainId, signatureDomainHeight: active ? activationHeight : null });
// The same node without its rule for hashes of a confirmed block.
export const networkInfoWithoutHashRule = () => { const info = releaseNetworkInfo(); info.forks.nonceEnforcement.activated = false; return info; };
// The same node before the number fork: a failed transaction leaves its number unused.
export const networkInfoBeforeNonceFork = () => { const info = releaseNetworkInfo(); info.forks.nonceIntegrity.activated = false; return info; };
