import { isDemosChainId } from "../internal/demosChainId.js";
import { TP1_APPROVED_CHAIN_IDENTITY } from "./node-endpoint.js";
import { TP1_REFUSED_CHAIN_IDENTITIES } from "./profile.js";

// Include the shared release deny-list as it grows. No Demos mainnet genesis
// is published in this snapshot. Never infer a genesis from a network label.
/** Known public chain identities that a private rig profile must never claim. */
export const DENIED_GENESIS = Object.freeze([TP1_APPROVED_CHAIN_IDENTITY, ...TP1_REFUSED_CHAIN_IDENTITIES]);

/** Known public signature chain ids that a private rig profile must never claim. */
export const DENIED_SIGNATURE_CHAIN_IDS: readonly number[] = Object.freeze([1]);

/** Refuse any public, mainnet, production, or malformed chain identity. Throws Error("rig_chain_refused"). */
export function assertPrivateChain(genesisHash: string, chainId: unknown): void {
  if (typeof genesisHash !== "string" || !/^[a-f0-9]{64}$/.test(genesisHash) || DENIED_GENESIS.includes(genesisHash) ||
      !isDemosChainId(chainId) ||
      (typeof chainId === "number" && DENIED_SIGNATURE_CHAIN_IDS.includes(chainId)) ||
      (typeof chainId === "string" && (!/^[a-zA-Z0-9_.:-]{1,128}$/.test(chainId) ||
        /main[-_.:]?net|^main$|production/i.test(chainId) || DENIED_GENESIS.includes(chainId.toLowerCase()) ||
        DENIED_SIGNATURE_CHAIN_IDS.includes(Number(chainId))))) {
    throw new Error("rig_chain_refused");
  }
}
