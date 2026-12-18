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

export const rigScope: AsyncLocalStorage<RigProfile> = new AsyncLocalStorage<RigProfile>();
export const activeRig = (): RigProfile | undefined => rigScope.getStore();
