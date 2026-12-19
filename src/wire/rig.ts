import { verify } from "node:crypto";
import { constants, closeSync, fstatSync, openSync, readSync } from "node:fs";
import { isAbsolute } from "node:path";
import { canonicalize } from "../canonical/jcs.js";
import { contentHash, sha256Hex } from "../canonical/hash.js";
import { readEvidence, stampEvidence } from "../internal/rig-evidence.js";
import { deepFreeze } from "../internal/deepFreeze.js";
import { activeRig, rigScope, type RigFile, type Signature, type RigProfile } from "../internal/rig-context.js";
import { assertPrivateChain } from "./rig-deny.js";
import { TP1_APPROVED_IDENTITY_RECORD, TP1_APPROVED_IDENTITY_RECORD_DIGESTS, TP1_REFUSED_FIXTURE_CHAIN_IDENTITIES } from "./profile.js";

export { activeRig, assertPrivateChain };
const MAX_BYTES = 65536;
const HEX = /^[0-9a-f]{64}$/;
const MAX_AGE_MS = 30 * 86400000;
const operations = ["fee", "nonce", "broadcast", "confirmation"];
const invalid = (): never => { throw new Error("rig_profile_invalid"); };
function check(ok: unknown): asserts ok { if (!ok) invalid(); }

export function privateRpcOrigin(value: unknown): boolean {
  if (typeof value !== "string" || !URL.canParse(value)) return false;
  const url = new URL(value);
  return value === url.origin && ["http:", "https:"].includes(url.protocol) &&
    (url.hostname === "[::1]" || /^(10|127|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(url.hostname) &&
      /^\d+\.\d+\.\d+\.\d+$/.test(url.hostname));
}

function raw(value: string, bytes: number): Buffer {
  check(typeof value === "string");
  const decoded = Buffer.from(value, "base64url");
  check(decoded.length === bytes && decoded.toString("base64url") === value);
  return decoded;
}

function signed(key: string, signature: Signature, text: string): void {
  raw(key, 32);
  check(signature.algorithm === "ed25519" && verify(null, Buffer.from(text),
    { key: { kty: "OKP", crv: "Ed25519", x: key }, format: "jwk" }, raw(signature.value, 64)));
}

// One native DEM rail. Reconstruct the entire signed document to close every
// object, including parameters, governance, and all three signature envelopes.
export function rigRail(stewardClaim: string, acceptedAt: number) {
  return { railVersion: 1, railId: "demos-native:DEM", railType: "demos-native",
    asset: { kind: "native-dem", symbol: "DEM", decimals: 9 }, network: { kind: "demos" },
    phaseHandler: "pay-dem", parameters: {}, availability: "live",
    governance: { proposedBy: stewardClaim, acceptedAt, anchoring: "in-code" } };
}

function validate(file: RigFile, now: number, operator: string, readOnly: boolean): void {
  const { signature: approval, ...profile } = file;
  check(profile.kind === "rig" && profile.version === 3);
  signed(operator, approval, "dacs-rig-profile:v3\n" + canonicalize(profile));
  const { chain, signatureChainId, blockTwoHash, rpcOrigins, sellerOrigins, directoryOrigins, policyOrigins, enrollmentAttestationKey, deployerPublicKey, deployment, railRecord } = file;
  const { genesisHash, chainId, genesisDataHash } = chain;
  check([genesisHash, genesisDataHash, blockTwoHash, deployerPublicKey].every(v => typeof v === "string" && HEX.test(v)));
  assertPrivateChain(genesisHash, chainId);
  check(!TP1_REFUSED_FIXTURE_CHAIN_IDENTITIES.includes(genesisHash));
  check(Number.isSafeInteger(signatureChainId) && signatureChainId >= 0);
  // Legacy named chains have a separate signature domain. Numeric text
  // must already be the exact decimal spelling, never a coerced alias.
  if (typeof chainId === "number") check(chainId === signatureChainId);
  if (typeof chainId === "string" && !Number.isNaN(Number(chainId))) check(chainId === String(signatureChainId));
  for (const origins of [rpcOrigins, sellerOrigins, directoryOrigins, policyOrigins]) {
    check(Array.isArray(origins) && origins.length > 0 && origins.length <= 16 &&
      new Set(origins).size === origins.length && origins.every(privateRpcOrigin));
  }
  raw(enrollmentAttestationKey, 32);
  const { payload, signature } = deployment;
  const { endpoint, observedAt, reportedVersion, commit, dirty, artifactSha256 } = payload;
  check(rpcOrigins.includes(new URL(endpoint).origin) && endpoint === new URL(endpoint).origin + "/");
  check(Number.isSafeInteger(observedAt) && now >= observedAt && (readOnly || now - observedAt <= MAX_AGE_MS));
  check(typeof reportedVersion === "string" && reportedVersion.trim().length > 0 && reportedVersion.length <= 64 &&
    typeof commit === "string" && /^[0-9a-f]{40}$/.test(commit) && typeof dirty === "boolean" &&
    typeof artifactSha256 === "string" && HEX.test(artifactSha256));
  const deployer = Buffer.from(deployerPublicKey, "hex").toString("base64url");
  signed(deployer, signature, "dacs-testnet-deployment:v1\n" + canonicalize(payload));
  const { stewardPublicKey, rail } = railRecord;
  check(new Set([operator, deployer, stewardPublicKey, enrollmentAttestationKey]).size === 4);
  const stewardClaim = "did:demos:agent:" + raw(stewardPublicKey, 32).toString("hex");
  const unsigned = rigRail(stewardClaim, Math.floor(observedAt / 1000));
  signed(stewardPublicKey, rail.signature, "dacs-rail:v1:" + contentHash(unsigned));
  check(canonicalize(file) === canonicalize({
    kind: "rig", version: 3, signature: { algorithm: "ed25519", value: approval.value },
    chain: { genesisHash, chainId, genesisDataHash }, signatureChainId, blockTwoHash,
    rpcOrigins, sellerOrigins, directoryOrigins, policyOrigins, enrollmentAttestationKey, deployerPublicKey,
    deployment: { schema: "dacs-testnet-deployment/v1",
      payload: { chainIdentity: genesisHash, endpoint, observedAt, reportedVersion, commit, dirty, artifactSha256, qualifiedOperations: operations },
      signature: { algorithm: "ed25519", value: signature.value } },
    railRecord: { stewardClaim, stewardPublicKey, railRegistryVersion: 1, production: false,
      rail: { ...unsigned, signature: { algorithm: "ed25519", signer: stewardClaim, value: rail.signature.value } } },
  }));
}

/** Offline verification can supply the trusted key directly. Scope selection
 * always uses the operator's environment and the current clock. */
export function parseRigProfile(bytes: Uint8Array, now = Date.now(), operator = process.env.DACS_RIG_OPERATOR_PUBLIC_KEY): RigProfile {
  return verifyProfile(bytes, now, operator, false);
}

function verifyProfile(bytes: Uint8Array, now: number, operator: string | undefined, readOnly: boolean): RigProfile {
  try {
    check(bytes.byteLength <= MAX_BYTES);
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    const file = JSON.parse(text) as RigFile;
    check(canonicalize(file) === text);
    check(operator);
    validate(file, now, operator, readOnly);
    const hash = sha256Hex(bytes);
    const recordId = "rig/" + hash;
    const record = { format: TP1_APPROVED_IDENTITY_RECORD.format, network: TP1_APPROVED_IDENTITY_RECORD.network,
      recordId, pinVersion: recordId, chainIdentity: file.chain.genesisHash,
      provenance: { source: "Private rig", approvedBy: "local operator", approvedAt: new Date(file.deployment.payload.observedAt).toISOString(),
        sourceKind: "confirmed-block-one-predecessor", documentation: "Private rig genesis and block two pinned by " + recordId } };
    return deepFreeze({ ...file, readOnly, hash, record, recordDigest: sha256Hex(canonicalize(record)),
      stamp: { kind: "rig" as const, hash } });
  } catch { return invalid(); }
}
export type { RigProfile };

function load(path: string, readOnly: boolean): RigProfile {
  check(isAbsolute(path));
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    check(stat.isFile() && stat.size <= MAX_BYTES);
    const bytes = Buffer.alloc(stat.size + 1);
    check(readSync(fd, bytes) === stat.size);
    return verifyProfile(bytes.subarray(0, stat.size), Date.now(), process.env.DACS_RIG_OPERATOR_PUBLIC_KEY, readOnly);
  } finally { closeSync(fd); }
}

export function withRigProfile<T>(path: string, run: (profile: RigProfile) => T | Promise<T>, stderr = process.stderr): Promise<T> {
  check(!activeRig()?.readOnly);
  return select(loadRigProfile(path), run, stderr);
}

export const loadRigProfile = (path: string): RigProfile => load(path, false);

/** Recheck a local selector under the access mode of the current command. */
export function matchesRigProfile(path: string): boolean {
  const rig = activeRig();
  return !!rig && load(path, rig.readOnly).hash === rig.hash;
}

/** Passive readback and offline inspection retain all checks except maximum age. */
export function withRigRecovery<T>(path: string, run: (profile: RigProfile) => T | Promise<T>, stderr = process.stderr): Promise<T> {
  return select(load(path, true), run, stderr);
}

/** Repeat at effect boundaries, including for a long-lived writer. */
export function assertRigWrite(): void {
  const rig = activeRig();
  if (!rig) return;
  const age = Date.now() - rig.deployment.payload.observedAt;
  check(!rig.readOnly && age >= 0 && age <= MAX_AGE_MS);
}

function select<T>(rig: RigProfile, run: (profile: RigProfile) => T | Promise<T>, stderr: typeof process.stderr): Promise<T> {
  check(!activeRig() || activeRig()?.hash === rig.hash);
  stderr.write(`WARNING rig mode profile sha256=${rig.hash} — not testnet evidence\n`);
  const selection = Object.freeze({ profile: rig, assertWrite: assertRigWrite, assertPrivateChain, readEvidence, stampEvidence });
  return Promise.resolve().then(() => rigScope.run(selection, run, rig));
}

export const networkIdentityRecord = () => activeRig()?.record ?? TP1_APPROVED_IDENTITY_RECORD;
export const networkIdentityDigests = () => {
  const rig = activeRig();
  return rig ? [rig.recordDigest] : TP1_APPROVED_IDENTITY_RECORD_DIGESTS;
};
export { networkStamp, readEvidence, stampEvidence } from "../internal/rig-evidence.js";
