// The only writer is the validated file selector. Keep this module internal.
// Concurrent operations and their async descendants inherit their own pins.
import { AsyncLocalStorage } from "node:async_hooks";

/** Ed25519 signature envelope used in signed rig profiles. */
export interface Signature { algorithm: "ed25519"; value: string }
interface Build {
  artifactSha256: string; chainIdentity: string; commit: string; dirty: boolean; endpoint: string;
  observedAt: number; qualifiedOperations: string[]; reportedVersion: string;
}
/** Canonical on-disk shape of a version 4 signed rig profile. */
export interface RigFile {
  kind: "rig"; version: 4;
  signature: Signature;
  chain: { genesisHash: string; chainId: string | number | null; genesisDataHash: string };
  blockTwoHash: string;
  signatureChainId: number;
  signatureDomainActivationHeight: number;
  rpcOrigins: string[];
  sellerOrigins: string[];
  directoryOrigins: string[];
  policyOrigins: string[];
  enrollmentAttestationKey: string;
  deployerPublicKey: string;
  deployment: { schema: string; payload: Build; signature: Signature };
  railRecord: { stewardPublicKey: string; stewardClaim: string; rail: { signature: Signature & { signer: string } } };
}
/** Verified, deeply frozen rig profile with derived identity record and evidence stamp. */
export interface RigProfile extends RigFile {
  readonly readOnly: boolean;
  hash: string;
  recordDigest: string;
  stamp: { kind: "rig"; hash: string };
  record: {
    format: string; network: string; recordId: string; pinVersion: string; chainIdentity: string;
    provenance: { source: string; approvedBy: string; approvedAt: string; sourceKind: string; documentation: string };
  };
}

// Only the selector loads the implementation of these operations. The
// ordinary wire entry point exposes a read-only lookup, never the scope writer.
/** Read-only view of an active rig selection stored in async context. */
export interface RigSelection {
  readonly profile: RigProfile;
  readonly assertNetwork: (info: unknown) => void;
  readonly committedInclusion: (status: unknown, blockNumber: number) => boolean;
  readonly validStatusReply: (reply: unknown) => boolean;
  readonly assertWrite: () => void;
  readonly trackWrite: <R>(write: () => Promise<R>) => Promise<R>;
  readonly assertPrivateChain: (genesisHash: string, chainId: unknown) => void;
  readonly readEvidence: <T>(record: T) => T;
  readonly stampEvidence: <T extends object>(record: T) => T;
}

export const rigScope = new AsyncLocalStorage<RigSelection>();

/** Return the active rig selection for the current async context, or undefined when unselected. */
export const selectedRig = (): RigSelection | undefined => rigScope.getStore();

/** Return the active verified rig profile for the current async context, or undefined when unselected. */
export const activeRig = (): RigProfile | undefined => selectedRig()?.profile;

/** Checks that later work still runs on the network that was selected when it was prepared. */
export interface NetworkGuard {
  /** Throws `network_profile_mismatch` under another profile, or when a profile was selected or lost since. */
  readonly assertSame: () => void;
  /** The same check, and under a profile also that this scope is still open and may write. */
  readonly assertWrite: () => void;
}

/**
 * Remember the network selected now: the active rig profile, or the public testnet without one. A session, approval or
 * transport keeps the guard and asks it directly before each signature, send or saved record.
 */
export function rememberNetwork(): NetworkGuard {
  const remembered = activeRig()?.hash;
  const assertSame = () => {
    if (activeRig()?.hash !== remembered) throw Object.assign(new Error("network_profile_mismatch"), { code: "network_profile_mismatch" });
  };
  return Object.freeze({
    assertSame,
    assertWrite: () => { assertSame(); selectedRig()?.assertWrite(); },
  });
}
