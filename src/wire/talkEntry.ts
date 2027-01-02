import { isCanonicalBase64Url } from "../artifacts/signaturePredicates.js";
import { isAttestationRef } from "../artifacts/validators.js";
import { sha256Hex } from "../canonical/hash.js";
import { canonicalize } from "../canonical/jcs.js";
import { admitRawJson } from "../canonical/rawJson.js";
import { signedBytes } from "../crypto/signedBytes.js";
import { isCanonicalJobId } from "../negotiate/jobId.js";
import type { NegotiationSignature } from "../negotiate/negotiationMessage.js";
import type { RfqSessionPartyBinding } from "../negotiate/rfq.js";
import { installedRelays, parseRelay, type Relay } from "./talkRelay.js";
import { claimKey, hasKeys, isClaim, isHash, isListingPin, isUint, ownedOrNothing, sameCanonical,
  verifyEd25519, type ListingPin } from "./validate.js";

export type Role = "buyer" | "seller";
export type Binding = {
  jobId: string;
  listingRef: ListingPin;
  parties: [RfqSessionPartyBinding & { role: "buyer" }, RfqSessionPartyBinding & { role: "seller" }];
  keys: Record<Role, { algorithm: "ed25519"; publicKey: string }>;
  relay: Relay;
  timeoutSec: number;
  lastTalkTime: number;
};

export const entryDomain = "dacs-x-rfq-entry:v1:";
export const digest = (value: unknown) => sha256Hex(canonicalize(value));

export function scope(job: Binding) {
  const { jobId, listingRef, parties, keys, relay, timeoutSec, lastTalkTime } = job;
  const [buyer, seller] = parties;
  if (!isCanonicalJobId(jobId) || !isListingPin(listingRef) || !isUint(lastTalkTime) ||
      !isUint(timeoutSec) || timeoutSec < 60 || timeoutSec > 14400 ||
      installedRelays.length !== 1 || !parseRelay(relay) || !sameCanonical(relay, installedRelays[0]?.relay) ||
      parties.length !== 2 || buyer.role !== "buyer" || seller.role !== "seller" ||
      buyer.primaryClaim === seller.primaryClaim) return null;
  for (const party of parties) {
    const key = keys[party.role];
    if (!hasKeys(party, ["role", "primaryClaim", "bundleHash", "vetRecordRef"]) ||
        !isClaim(party.primaryClaim) || !isHash(party.bundleHash) || !isAttestationRef(party.vetRecordRef) ||
        key.algorithm !== "ed25519" || key.publicKey !== claimKey(party.primaryClaim)) return null;
  }
  return { jobId, listingRef, buyer: buyer.primaryClaim, seller: seller.primaryClaim };
}

export function deadline(job: Binding, now: number) {
  const end = now + job.timeoutSec * 1000;
  return isUint(now) && isUint(end) ? Math.min(end, job.lastTalkTime) : -1;
}

export type Entry = NonNullable<ReturnType<typeof scope>> & Relay & {
  entryVersion: "1"; entryKey: string; expiresAt: number; signature: NegotiationSignature;
};

export function readEntry(job: Binding, input: unknown, now: number): Entry | null {
  try {
    const pins = scope(job);
    const value = input instanceof Uint8Array ? admitRawJson(input, { maxBytes: 16380 }) : ownedOrNothing(input);
    if (!pins || !hasKeys(value, ["entryVersion", "jobId", "listingRef", "buyer", "seller",
      "origin", "nodeKey", "l2psUid", "entryKey", "expiresAt", "signature"])) return null;
    const { signature, entryKey, expiresAt, ...rest } = value;
    if (!sameCanonical(rest, { entryVersion: "1", ...pins, ...job.relay }) || !isHash(entryKey) ||
        !isUint(expiresAt) || expiresAt < now || expiresAt > deadline(job, now) ||
        !hasKeys(signature, ["signatureVersion", "signer", "algorithm", "value"]) ||
        signature.signatureVersion !== "1" || signature.algorithm !== "ed25519" || signature.signer !== pins.seller ||
        typeof signature.value !== "string" || signature.value.length !== 86 || !isCanonicalBase64Url(signature.value)) return null;
    const point = BigInt("0x" + Buffer.from(entryKey, "hex").reverse().toString("hex"));
    const bytes = signedBytes(entryDomain, digest({ ...rest, entryKey, expiresAt }));
    if (point <= 1n || point >= (1n << 255n) - 20n ||
        !verifyEd25519(bytes, Buffer.from(signature.value, "base64url"), job.keys.seller.publicKey)) return null;
    return { entryVersion: "1", ...pins, ...job.relay, entryKey, expiresAt,
      signature: { signatureVersion: "1", signer: pins.seller, algorithm: "ed25519", value: signature.value } };
  } catch {
    return null;
  }
}
