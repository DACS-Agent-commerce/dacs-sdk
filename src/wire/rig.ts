import { constants, closeSync, fstatSync, openSync, readSync } from "node:fs";
import { isAbsolute } from "node:path";
import { isCanonicalBase64Url } from "../artifacts/signaturePredicates.js";
import { ed25519Verify, publicKeyFromRaw } from "../crypto/ed25519Verify.js";
import { hasKeys, isHash, isRecord, isUint, ownedFields } from "./validate.js";
import { canonicalize } from "../canonical/jcs.js";
import { contentHash, sha256Hex } from "../canonical/hash.js";
import { readEvidence, stampEvidence } from "../internal/rig-evidence.js";
import { deepFreeze } from "../internal/deepFreeze.js";
import { activeRig, rigScope, selectedRig, type RigFile, type Signature, type RigProfile } from "../internal/rig-context.js";
import { assertPrivateChain, DENIED_SIGNATURE_CHAIN_IDS } from "./rig-deny.js";
import { TP1_APPROVED_IDENTITY_RECORD, TP1_APPROVED_IDENTITY_RECORD_DIGESTS, TP1_REFUSED_FIXTURE_CHAIN_IDENTITIES } from "./profile.js";

export { activeRig, assertPrivateChain };

const MAX_BYTES = 65536;
const MAX_ORIGINS = 16;
const MAX_AGE_MS = 30 * 86_400_000;
const MAX_OBSERVED_AT_MS = 8_640_000_000_000_000;
const OPERATIONS = ["fee", "nonce", "broadcast", "confirmation"] as const;

/** Independent local selection and the selected connection's getNetworkInfo result. */
export interface RigProfilePins {
  readonly hash: string;
  readonly networkInfo: unknown;
}

/** Stable failure reasons reported by {@link RigProfileError}. */
export type RigProfileFailure =
  | "path_invalid" | "file_unreadable" | "file_size_invalid" | "file_changed"
  | "utf8_invalid" | "json_invalid" | "noncanonical" | "profile_shape_invalid" | "profile_version_unsupported"
  | "operator_key_missing" | "operator_key_invalid" | "operator_signature_invalid"
  | "digest_invalid" | "digest_mismatch" | "chain_invalid" | "signature_chain_invalid" | "public_signature_chain_id" | "signature_chain_mismatch" | "block_two_hash_invalid"
  | "activation_height_invalid" | "activation_height_mismatch"
  | "network_chain_invalid" | "network_chain_mismatch" | "network_fork_invalid" | "network_fork_inactive" | "network_height_invalid"
  | "rpc_origins_invalid" | "seller_origins_invalid" | "directory_origins_invalid" | "policy_origins_invalid"
  | "enrollment_key_invalid" | "deployer_key_invalid" | "deployment_invalid" | "deployment_chain_mismatch"
  | "deployment_build_invalid" | "deployment_operations_invalid" | "deployment_endpoint_invalid" | "deployment_signature_invalid"
  | "clock_invalid" | "deployment_time_invalid" | "deployment_future" | "deployment_stale"
  | "key_reuse" | "read_only" | "profile_mismatch"
  | "rail_record_invalid" | "steward_key_invalid" | "steward_claim_mismatch" | "rail_invalid" | "rail_signature_invalid";

/** Sanitized rig profile refusal carrying only a stable code and failure reason. */
export class RigProfileError extends Error {
  readonly code = "rig_profile_invalid";
  constructor(readonly reason: RigProfileFailure) {
    super(`rig_profile_invalid (${reason})`);
  }
}

function check(ok: unknown, reason: RigProfileFailure): asserts ok {
  if (!ok) throw new RigProfileError(reason);
}

// Never attach a filesystem, decoder, parser or crypto exception to the local failure.
function attempt<T>(reason: RigProfileFailure, action: () => T): T {
  try { return action(); } catch { throw new RigProfileError(reason); }
}

function readProfile(path: string): Buffer {
  check(typeof path === "string" && isAbsolute(path), "path_invalid");
  const fd = attempt("file_unreadable", () => openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK));
  try {
    const stat = attempt("file_unreadable", () => fstatSync(fd));
    check(stat.isFile(), "file_unreadable");
    check(stat.size > 0 && stat.size <= MAX_BYTES, "file_size_invalid");
    const bytes = Buffer.alloc(stat.size + 1);
    const count = attempt("file_unreadable", () => readSync(fd, bytes));
    check(count === stat.size, "file_changed");
    return bytes.subarray(0, count);
  } finally {
    attempt("file_unreadable", () => closeSync(fd));
  }
}

function publicKey(value: unknown): value is string {
  return typeof value === "string" && value.length === 43 && isCanonicalBase64Url(value);
}

function verifies(signature: unknown, message: string, key: Buffer): signature is Signature {
  if (!hasKeys(signature, ["algorithm", "value"]) || signature.algorithm !== "ed25519" ||
      !isCanonicalBase64Url(signature.value) || signature.value.length !== 86) return false;
  try {
    return ed25519Verify(Buffer.from(message), Buffer.from(signature.value, "base64url"), publicKeyFromRaw(key));
  } catch { return false; }
}

/** Return true when `value` is a canonical http/https loopback or RFC 1918 IPv4 origin with no path, credentials, query, or fragment. */
export function privateRpcOrigin(value: unknown): boolean {
  if (typeof value !== "string" || !URL.canParse(value)) return false;
  const url = new URL(value);
  return value === url.origin && ["http:", "https:"].includes(url.protocol) &&
    (url.hostname === "[::1]" || (/^(10|127|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(url.hostname) &&
      /^\d+\.\d+\.\d+\.\d+$/.test(url.hostname)));
}

function validOrigins(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.length <= MAX_ORIGINS &&
    new Set(value).size === value.length && value.every(privateRpcOrigin);
}

function checkAge(observedAt: unknown, now: number, readOnly: boolean): asserts observedAt is number {
  check(isUint(now), "clock_invalid");
  check(isUint(observedAt) && observedAt <= MAX_OBSERVED_AT_MS, "deployment_time_invalid");
  check(observedAt <= now, "deployment_future");
  check(readOnly || now - observedAt <= MAX_AGE_MS, "deployment_stale");
}

function verifyDeployment(deployment: unknown, deployer: Buffer, chainIdentity: string, rpcOrigins: string[], now: number, readOnly: boolean) {
  check(hasKeys(deployment, ["schema", "payload", "signature"]) && deployment.schema === "dacs-testnet-deployment/v1", "deployment_invalid");
  const { payload, signature } = deployment;
  check(hasKeys(payload, ["artifactSha256", "chainIdentity", "commit", "dirty", "reportedVersion", "endpoint", "observedAt", "qualifiedOperations"]), "deployment_invalid");
  check(payload.chainIdentity === chainIdentity, "deployment_chain_mismatch");
  check(isHash(payload.artifactSha256) && typeof payload.commit === "string" && /^[0-9a-f]{40}$/.test(payload.commit) &&
    typeof payload.dirty === "boolean" && typeof payload.reportedVersion === "string" &&
    payload.reportedVersion.trim().length > 0 && payload.reportedVersion.length <= 64, "deployment_build_invalid");
  check(canonicalize(payload.qualifiedOperations) === canonicalize(OPERATIONS), "deployment_operations_invalid");
  check(rpcOrigins.some(origin => payload.endpoint === origin + "/"), "deployment_endpoint_invalid");
  checkAge(payload.observedAt, now, readOnly);
  check(verifies(signature, "dacs-testnet-deployment:v1\n" + canonicalize(payload), deployer), "deployment_signature_invalid");
  return payload.observedAt;
}

/** Build the canonical unsigned native DEM v1 rail record attested by a rig rail steward. */
export function rigRail(stewardClaim: string, acceptedAt: number) {
  return {
    railId: "demos-native:DEM", railVersion: 1, railType: "demos-native", availability: "live",
    asset: { kind: "native-dem", symbol: "DEM", decimals: 9 }, network: { kind: "demos" },
    phaseHandler: "pay-dem", parameters: {}, governance: { proposedBy: stewardClaim, acceptedAt, anchoring: "in-code" },
  } as const;
}

function verifyRail(record: unknown, observedAt: number) {
  check(hasKeys(record, ["stewardPublicKey", "stewardClaim", "railRegistryVersion", "production", "rail"]) &&
    record.railRegistryVersion === 1 && record.production === false, "rail_record_invalid");
  const { stewardPublicKey, stewardClaim, rail } = record;
  check(publicKey(stewardPublicKey), "steward_key_invalid");
  const key = Buffer.from(stewardPublicKey, "base64url");
  check(stewardClaim === "did:demos:agent:" + key.toString("hex"), "steward_claim_mismatch");
  check(isRecord(rail), "rail_invalid");
  const { signature, ...body } = rail;
  check(canonicalize(body) === canonicalize(rigRail(stewardClaim, Math.floor(observedAt / 1000))), "rail_invalid");
  check(hasKeys(signature, ["signer", "algorithm", "value"]) && signature.signer === stewardClaim &&
    verifies({ algorithm: signature.algorithm, value: signature.value }, "dacs-rail:v1:" + contentHash(body), key), "rail_signature_invalid");
  return stewardPublicKey;
}

// The node commits execution in the successor of the inclusion block. The reply
// must name the height it was read at, and that height must cover the result.
function committedInclusion(rig: RigProfile, status: unknown, blockNumber: number): boolean {
  const fields = ["state", "blockNumber", "resultCommittedInBlock", "checkedThroughBlock"];
  if (!isUint(blockNumber) || blockNumber < 1 || blockNumber < rig.signatureDomainActivationHeight ||
      !Number.isSafeInteger(blockNumber + 1)) return false;
  if (!hasKeys(status, fields) || !isUint(status.checkedThroughBlock) || status.checkedThroughBlock < blockNumber + 1) return false;
  return status.state === "included" && status.blockNumber === blockNumber && status.resultCommittedInBlock === blockNumber + 1;
}

function validStatusReply(reply: unknown): boolean {
  return hasKeys(reply, ["result", "response", "extra", "require_reply"]) && reply.result === 200 &&
    reply.require_reply === false && (reply.extra === "" || reply.extra === null);
}

/** Read and validate the active signature domain from a fresh getNetworkInfo response. Throws {@link RigProfileError}. */
export function rigSignatureDomain(info: unknown) {
  const network = attempt("network_chain_invalid", () => ownedFields(info, ["chainId", "forks"]));
  check(isUint(network.chainId), "network_chain_invalid");
  check(!DENIED_SIGNATURE_CHAIN_IDS.includes(network.chainId), "public_signature_chain_id");
  const { signatureDomain } = attempt("network_fork_invalid", () => ownedFields(network.forks, ["signatureDomain"]));
  const fork = attempt("network_fork_invalid", () => ownedFields(signatureDomain, ["activated", "activationHeight"]));
  check(typeof fork.activated === "boolean", "network_fork_invalid");
  check(fork.activated, "network_fork_inactive");
  check(isUint(fork.activationHeight), "network_height_invalid");
  return { signatureChainId: network.chainId, signatureDomainActivationHeight: fork.activationHeight };
}

function assertRigNetwork(rig: RigProfile, info: unknown): void {
  const domain = rigSignatureDomain(info);
  check(domain.signatureChainId === rig.signatureChainId, "network_chain_mismatch");
  check(domain.signatureDomainActivationHeight === rig.signatureDomainActivationHeight, "activation_height_mismatch");
}

function validate(file: unknown, now: number, operator: string | undefined, readOnly: boolean): asserts file is RigFile {
  check(isRecord(file) && file.kind === "rig", "profile_shape_invalid");
  check(file.version === 4, "profile_version_unsupported");
  check(operator !== undefined && operator !== "", "operator_key_missing");
  check(publicKey(operator), "operator_key_invalid");
  const { signature, ...body } = file;
  check(verifies(signature, "dacs-rig-profile:v4\n" + canonicalize(body), Buffer.from(operator, "base64url")), "operator_signature_invalid");
  check(hasKeys(body, ["kind", "version", "chain", "signatureChainId", "signatureDomainActivationHeight", "blockTwoHash",
    "rpcOrigins", "sellerOrigins", "directoryOrigins", "policyOrigins", "enrollmentAttestationKey", "deployerPublicKey",
    "deployment", "railRecord"]), "profile_shape_invalid");
  const { chain, signatureChainId, signatureDomainActivationHeight, blockTwoHash, enrollmentAttestationKey } = body;
  check(isUint(signatureDomainActivationHeight), "activation_height_invalid");
  check(hasKeys(chain, ["chainId", "genesisHash", "genesisDataHash"]) &&
    isHash(chain.genesisHash) && isHash(chain.genesisDataHash), "chain_invalid");
  const { chainId, genesisHash } = chain;
  attempt("chain_invalid", () => assertPrivateChain(genesisHash, chainId));
  check(!TP1_REFUSED_FIXTURE_CHAIN_IDENTITIES.includes(genesisHash), "chain_invalid");
  check(isUint(signatureChainId), "signature_chain_invalid");
  check(!DENIED_SIGNATURE_CHAIN_IDS.includes(signatureChainId), "public_signature_chain_id");
  // Named chains can have a separate signature domain. Numeric text must be canonical.
  if (typeof chainId === "number") check(chainId === signatureChainId, "signature_chain_mismatch");
  if (typeof chainId === "string" && !Number.isNaN(Number(chainId))) check(chainId === String(signatureChainId), "signature_chain_mismatch");
  check(isHash(blockTwoHash), "block_two_hash_invalid");

  const { rpcOrigins, sellerOrigins, directoryOrigins, policyOrigins } = body;
  check(validOrigins(rpcOrigins), "rpc_origins_invalid");
  check(validOrigins(sellerOrigins), "seller_origins_invalid");
  check(validOrigins(directoryOrigins), "directory_origins_invalid");
  check(validOrigins(policyOrigins), "policy_origins_invalid");
  check(publicKey(enrollmentAttestationKey), "enrollment_key_invalid");
  check(isHash(body.deployerPublicKey), "deployer_key_invalid");
  const deployer = Buffer.from(body.deployerPublicKey, "hex");
  const observedAt = verifyDeployment(body.deployment, deployer, genesisHash, rpcOrigins, now, readOnly);
  const steward = verifyRail(body.railRecord, observedAt);
  check(new Set([operator, deployer.toString("base64url"), steward, enrollmentAttestationKey]).size === 4, "key_reuse");
}

/**
 * Parse and verify canonical v4 rig profile bytes without activating a scope.
 * Returns a deeply frozen {@link RigProfile}; throws {@link RigProfileError} on any violation.
 */
export function parseRigProfile(bytes: Uint8Array, now: number, operator: string): RigProfile {
  return verifyProfile(bytes, now, operator, false);
}

function verifyProfile(bytes: Uint8Array, now: number, operator: string | undefined, readOnly: boolean): RigProfile {
  check(bytes instanceof Uint8Array && bytes.byteLength > 0 && bytes.byteLength <= MAX_BYTES, "file_size_invalid");
  const text = attempt("utf8_invalid", () => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
  check(!text.startsWith("\ufeff"), "noncanonical");
  const file: unknown = attempt("json_invalid", () => JSON.parse(text));
  check(attempt("noncanonical", () => canonicalize(file)) === text, "noncanonical");
  validate(file, now, operator, readOnly);
  const hash = sha256Hex(bytes);
  const recordId = "rig/" + hash;
  const record = { format: TP1_APPROVED_IDENTITY_RECORD.format, network: TP1_APPROVED_IDENTITY_RECORD.network,
    recordId, pinVersion: recordId, chainIdentity: file.chain.genesisHash,
    provenance: { source: "Private rig", approvedBy: "local operator", approvedAt: new Date(file.deployment.payload.observedAt).toISOString(),
      sourceKind: "confirmed-block-one-predecessor", documentation: "Private rig genesis and block two pinned by " + recordId } };
  return deepFreeze({ ...file, readOnly, hash, record, recordDigest: sha256Hex(canonicalize(record)),
    stamp: { kind: "rig" as const, hash } });
}

export type { RigProfile };

function load(path: string, readOnly: boolean, pins?: RigProfilePins): RigProfile {
  const rig = verifyProfile(readProfile(path), Date.now(), process.env.DACS_RIG_OPERATOR_PUBLIC_KEY, readOnly);
  if (pins !== undefined) {
    const { hash, networkInfo } = attempt("digest_invalid", () => ownedFields(pins, ["hash", "networkInfo"]));
    check(isHash(hash), "digest_invalid");
    check(rig.hash === hash, "digest_mismatch");
    assertRigNetwork(rig, networkInfo);
  }
  return rig;
}

/**
 * Load, verify, and activate a write-capable rig profile for the async scope of `run`.
 * Returns the callback result; throws {@link RigProfileError} before entering `run` on refusal.
 */
export function withRigProfile<T>(
  path: string, run: (profile: RigProfile) => T | Promise<T>, stderr: { write(text: string): unknown } = process.stderr, pins?: RigProfilePins,
): Promise<T> {
  check(!activeRig()?.readOnly, "read_only");
  return select(loadRigProfile(path, pins), run, stderr);
}

/**
 * Read and verify a signed rig profile from an absolute file path without entering a scope.
 * Supplying independent pins also verifies the canonical SHA-256 digest and live signature domain.
 * Throws {@link RigProfileError} on any violation.
 */
export const loadRigProfile = (path: string, pins?: RigProfilePins): RigProfile => load(path, false, pins);

/** Return true when `path` verifies to the same digest as the active rig profile under the current access mode. */
export function matchesRigProfile(path: string): boolean {
  const rig = activeRig();
  return !!rig && load(path, rig.readOnly).hash === rig.hash;
}

/**
 * Load, verify, and activate a read-only rig profile for passive readback or offline inspection.
 * Retains all checks except maximum qualification age; throws {@link RigProfileError} on refusal.
 */
export function withRigRecovery<T>(
  path: string, run: (profile: RigProfile) => T | Promise<T>, stderr: { write(text: string): unknown } = process.stderr, pins?: RigProfilePins,
): Promise<T> {
  return select(load(path, true, pins), run, stderr);
}

function assertWritable(rig: RigProfile): void {
  check(!rig.readOnly, "read_only");
  checkAge(rig.deployment.payload.observedAt, Date.now(), false);
}

/** Enforce write eligibility, open scope, and current qualification age for the active rig scope; no-op under TP-1. Throws {@link RigProfileError}. */
export function assertRigWrite(): void {
  selectedRig()?.assertWrite();
}

function select<T>(rig: RigProfile, run: (profile: RigProfile) => T | Promise<T>, stderr: { write(text: string): unknown }): Promise<T> {
  const outer = selectedRig();
  check(!outer || outer.profile.hash === rig.hash, "profile_mismatch");
  // A write scope inside another one belongs to it: the outer scope waits for it, and one started too late is refused.
  return outer && !rig.readOnly ? outer.trackWrite(() => enter(rig, run, stderr)) : enter(rig, run, stderr);
}

function enter<T>(rig: RigProfile, run: (profile: RigProfile) => T | Promise<T>, stderr: { write(text: string): unknown }): Promise<T> {
  stderr.write(`WARNING rig mode profile sha256=${rig.hash} — not testnet evidence\n`);
  let closed = false;
  const activeWrites = new Set<Promise<unknown>>();
  const own = () => check(activeRig() === rig, "profile_mismatch");
  const assertOpenWrite = () => {
    own();
    check(!closed, "profile_mismatch");
    assertWritable(rig);
  };
  const selection = Object.freeze({
    profile: rig,
    assertNetwork: (info: unknown) => { own(); assertRigNetwork(rig, info); },
    committedInclusion: (status: unknown, blockNumber: number) => { own(); return committedInclusion(rig, status, blockNumber); },
    validStatusReply: (reply: unknown) => { own(); return validStatusReply(reply); },
    assertWrite: assertOpenWrite,
    trackWrite: <R>(write: () => Promise<R>): Promise<R> => {
      assertOpenWrite();
      const pending = Promise.resolve().then(write);
      activeWrites.add(pending);
      const done = () => { activeWrites.delete(pending); };
      void pending.then(done, done);
      // A promise of its own: `done` handles only `pending`, so an error nobody awaits is still reported.
      return pending.then((value) => value);
    },
    assertPrivateChain: (genesisHash: string, chainId: unknown) => { own(); assertPrivateChain(genesisHash, chainId); },
    readEvidence: <R>(record: R) => { own(); return readEvidence(record); },
    stampEvidence: <R extends object>(record: R) => { own(); return stampEvidence(record); },
  });
  return Promise.resolve().then(async () => {
    try {
      return await rigScope.run(selection, run, rig);
    } finally {
      closed = true;
      while (activeWrites.size > 0) await Promise.allSettled([...activeWrites]);
    }
  });
}

/** Return the active rig identity record, or the approved TP-1 identity record when no rig is active. */
export const networkIdentityRecord = () => activeRig()?.record ?? TP1_APPROVED_IDENTITY_RECORD;

/** Return the approved identity record digests for the active rig profile, or the TP-1 digests when unselected. */
export const networkIdentityDigests = () => {
  const rig = activeRig();
  return rig ? [rig.recordDigest] : TP1_APPROVED_IDENTITY_RECORD_DIGESTS;
};

/**
 * Return the text a local store keeps as the mark of the active rig profile, or undefined under TP-1.
 * The text is only stored and compared; it is not canonical JSON, and nothing signs or hashes it.
 */
export const networkStamp = (): string | undefined => {
  const rig = activeRig();
  return rig ? `{"kind":"rig","hash":"${rig.hash}"}` : undefined;
};

/**
 * Return whether `stored` is the mark of `rig`, by default the active rig profile. Exactly two texts are: the one
 * {@link networkStamp} returns and the same two members in the other order. Without a profile only a missing mark
 * (undefined) is accepted.
 */
export function matchesNetworkStamp(stored: unknown, rig = activeRig()): boolean {
  if (!rig) return stored === undefined;
  return stored === `{"kind":"rig","hash":"${rig.hash}"}` || stored === `{"hash":"${rig.hash}","kind":"rig"}`;
}

export { readEvidence, stampEvidence } from "../internal/rig-evidence.js";
