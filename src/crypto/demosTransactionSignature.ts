// Demos transaction signature form and Ed25519 verification against a node's `getNetworkInfo` reply.
import { SubstrateError } from "../errors.js";
import { isRecord } from "../internal/isRecord.js";
import {
  readOsActiveNetworkInfo,
  type DemosNodeCall,
  type OsDenominationStage,
} from "../internal/osDenomination.js";
import { ed25519Verify, publicKeyFromRaw } from "./ed25519Verify.js";

/** Refusal code when the node does not report a readable transaction signature domain or a signed transaction does not match it. */
export const SIGNATURE_DOMAIN_REQUIRED = "substrate.signature_domain_required" as const;

const ADDRESS = /^0x([0-9a-f]{64})$/i;
const ED25519_SIGNATURE = /^(?:0x)?([0-9a-f]{128})$/i;

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const stageSuffix = (stage: OsDenominationStage): string =>
  stage === "before-sign"
    ? "; nothing was signed"
    : stage === "signed-unsaved"
      ? "; a transaction was signed and nothing was saved or sent"
      : "";

/**
 * What a transaction signature over `hash` covers for a transaction that is not
 * in a block yet, by the node's `getNetworkInfo` answer: the bare `hash` while
 * `forks.signatureDomain` is inactive, or `demos-tx:v1:<chain id>:<hash>` once
 * it is active. Null when the answer does not say or lacks valid `chainId` or
 * `activationHeight` while active.
 */
export function demosCurrentSignedMessage(networkInfo: unknown, hash: string): string | null {
  const domain = isRecord(networkInfo) && isRecord(networkInfo.forks)
    ? networkInfo.forks.signatureDomain
    : undefined;
  if (!isRecord(networkInfo) || !isRecord(domain) || typeof domain.activated !== "boolean") {
    return null;
  }
  if (!domain.activated) return hash;
  if (!isCount(networkInfo.chainId) || !isCount(domain.activationHeight)) return null;
  return `demos-tx:v1:${networkInfo.chainId}:${hash}`;
}

/**
 * What the signature over the transaction `hash` in block `blockNumber` covers,
 * by the node's `getNetworkInfo` answer: the hash itself, or
 * `demos-tx:v1:<chain id>:<hash>` from the activation height of the signature
 * domain on. Null when the answer does not say.
 */
export function demosSignedMessage(
  networkInfo: unknown,
  hash: string,
  blockNumber: unknown,
): string | null {
  const current = demosCurrentSignedMessage(networkInfo, hash);
  if (current === null || current === hash) return current;
  const activationHeight = (
    (networkInfo as { forks: { signatureDomain: { activationHeight: number } } })
      .forks.signatureDomain.activationHeight
  );
  if (!isCount(blockNumber)) return null;
  return blockNumber < activationHeight ? hash : current;
}

/** True when `signature` is a valid Ed25519 signature by `sender` over UTF-8 `message`. */
export function demosSignedBy(sender: string, message: string, signature: unknown): boolean {
  if (!isRecord(signature) || signature.type !== "ed25519" || typeof signature.data !== "string") {
    return false;
  }
  const key = ADDRESS.exec(sender)?.[1];
  const bytes = ED25519_SIGNATURE.exec(signature.data)?.[1];
  return (
    key !== undefined &&
    bytes !== undefined &&
    ed25519Verify(
      Buffer.from(message, "utf8"),
      Buffer.from(bytes, "hex"),
      publicKeyFromRaw(Buffer.from(key, "hex")),
    )
  );
}

/**
 * Throws `substrate.signature_domain_required` unless `info` reports a readable
 * `forks.signatureDomain` (boolean `activated`, plus safe non-negative integer
 * `chainId` and `activationHeight` when active).
 */
export function assertSignatureDomainReadable(
  info: unknown,
  stage: OsDenominationStage = "before-sign",
): void {
  if (demosCurrentSignedMessage(info, "") === null) {
    throw new SubstrateError(
      `the node does not report a readable signature domain${stageSuffix(stage)}`,
      { code: "substrate.signature_domain_required" },
    );
  }
}

/**
 * Queries `nodeCall("getNetworkInfo", {})` directly once and verifies both
 * `forks.osDenomination.activated === true` and a readable `forks.signatureDomain`.
 */
export async function readActiveDemosNetworkInfo(
  nodeCall: DemosNodeCall,
  options: {
    snapshot?: (value: unknown) => unknown;
    stage?: OsDenominationStage;
  } = {},
): Promise<Record<string, unknown>> {
  const stage = options.stage ?? "before-sign";
  const info = await readOsActiveNetworkInfo(nodeCall, options);
  assertSignatureDomainReadable(info, stage);
  return info;
}

/**
 * Verifies after signing and before saving or sending that `signature` is a valid
 * Ed25519 signature by `sender` over the exact message required by `networkInfo`
 * for `hash`. Refuses with `substrate.signature_domain_required` and
 * `; a transaction was signed and nothing was saved or sent` otherwise.
 */
export function assertDemosSignedTransactionMatchesNetwork(
  networkInfo: unknown,
  sender: string,
  hash: string,
  signature: unknown,
): void {
  const message = demosCurrentSignedMessage(networkInfo, hash);
  if (message === null) {
    throw new SubstrateError(
      "the node does not report a readable signature domain; a transaction was signed and nothing was saved or sent",
      { code: "substrate.signature_domain_required" },
    );
  }
  if (!demosSignedBy(sender, message, signature)) {
    throw new SubstrateError(
      "the signed transaction signature does not match the node's signature domain for the sender; a transaction was signed and nothing was saved or sent",
      { code: "substrate.signature_domain_required" },
    );
  }
}
