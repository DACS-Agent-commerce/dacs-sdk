// The only writer is the validated file selector. Keep this module internal.
// Concurrent operations and their async descendants inherit their own pins.
import { AsyncLocalStorage } from "node:async_hooks";
export interface Signature { algorithm: "ed25519"; value: string }
interface Build {
  artifactSha256: string; chainIdentity: string; commit: string; dirty: boolean; endpoint: string;
  observedAt: number; qualifiedOperations: string[]; reportedVersion: string;
}
export interface RigFile {
  kind: "rig"; version: 3;
  signature: Signature;
  chain: { genesisHash: string; chainId: string | number | null; genesisDataHash: string };
  blockTwoHash: string;
  signatureChainId: number;
  rpcOrigins: string[];
  sellerOrigins: string[];
  directoryOrigins: string[];
  policyOrigins: string[];
  enrollmentAttestationKey: string;
  deployerPublicKey: string;
  deployment: { schema: string; payload: Build; signature: Signature };
  railRecord: { stewardPublicKey: string; stewardClaim: string; rail: { signature: Signature & { signer: string } } };
}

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
interface RigSelection {
  readonly profile: RigProfile;
  readonly assertWrite: () => void;
  readonly assertPrivateChain: (genesisHash: string, chainId: unknown) => void;
  readonly readEvidence: <T>(record: T) => T;
  readonly stampEvidence: <T extends object>(record: T) => T;
}
export const rigScope = new AsyncLocalStorage<RigSelection>();
export const selectedRig = (): RigSelection | undefined => rigScope.getStore();
export const activeRig = (): RigProfile | undefined => selectedRig()?.profile;
