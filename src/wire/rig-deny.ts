import { TP1_APPROVED_CHAIN_IDENTITY } from "./node-endpoint.js";
import { TP1_REFUSED_CHAIN_IDENTITIES } from "./approval.js";

// Include the shared release deny-list as it grows. No Demos mainnet genesis
// is published in this snapshot. Never infer a genesis from a network label.
export const DENIED_GENESIS = Object.freeze([TP1_APPROVED_CHAIN_IDENTITY, ...TP1_REFUSED_CHAIN_IDENTITIES]);

export function assertPrivateChain(genesisHash: string, chainId: string | null): void {
  if (!/^[a-f0-9]{64}$/.test(genesisHash) || DENIED_GENESIS.includes(genesisHash) ||
      (chainId !== null && (typeof chainId !== "string" || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(chainId) ||
        /main[-_.:]?net|^main$|production/i.test(chainId) || DENIED_GENESIS.includes(chainId.toLowerCase())))) {
    throw new Error("rig_chain_refused");
  }
}
