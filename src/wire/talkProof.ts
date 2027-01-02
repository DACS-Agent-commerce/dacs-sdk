import { isCanonicalBase64Url } from "../artifacts/signaturePredicates.js";
import type { VerificationDecision } from "../artifacts/types.js";
import { contentHash } from "../canonical/hash.js";
import { canonicalize } from "../canonical/jcs.js";
import { admitRawJson, copyRawBytes } from "../canonical/rawJson.js";
import { signedBytes } from "../crypto/signedBytes.js";
import type {
  NegotiationMember, NegotiationSignature,
} from "../negotiate/negotiationMessage.js";
import { claimKey, hasKeys, isClaim, isHash, isUint, verifyEd25519 } from "./validate.js";

const DOMAIN = "dacs-channel-receipt:v1:";
const COORDINATES = ["channelId", "sequence", "messageHash"];
type Target = { channelId: string; sequence: number; messageHash: string };
type Unsigned = Target & { channelReceiptVersion: "1"; receiver: string };
type Receipt = Unsigned & { signature: NegotiationSignature };

function validTarget(target: Target): boolean {
  return isHash(target.channelId) && isUint(target.sequence) && target.sequence > 0 && isHash(target.messageHash);
}

function signatureValue(value: unknown): value is string {
  return typeof value === "string" && value.length === 86 && isCanonicalBase64Url(value);
}

function verifies(receipt: Receipt): boolean {
  return verifyEd25519(signedBytes(DOMAIN, contentHash(receipt)),
    Buffer.from(receipt.signature.value, "base64url"), claimKey(receipt.receiver));
}

function parseReceipt(input: Uint8Array): Receipt | null {
  try {
    const limit = { maxBytes: 16_380 };
    const bytes = copyRawBytes(input, limit);
    const value = admitRawJson(bytes, limit);
    // The closed receipt and signature schemas admit only two object levels.
    if (!hasKeys(value, ["channelReceiptVersion", ...COORDINATES, "receiver", "signature"]) ||
        value.channelReceiptVersion !== "1" || !isHash(value.channelId) || !isHash(value.messageHash) ||
        !isUint(value.sequence) || value.sequence === 0 || !isClaim(value.receiver)) return null;
    const sig = value.signature;
    if (!hasKeys(sig, ["signatureVersion", "signer", "algorithm", "value"]) ||
        sig.signatureVersion !== "1" || !isClaim(sig.signer) || typeof sig.algorithm !== "string" ||
        !sig.algorithm || !signatureValue(sig.value) || !Buffer.from(canonicalize(value)).equals(bytes)) return null;
    return value as Receipt;
  } catch {
    return null;
  }
}

type Authority = {
  peer: string;
  opening: (NegotiationMember & { channelId: string }) | null;
  current: () => (NegotiationMember & { revoked: boolean | null }) | null;
  nowMs: () => number;
};

function keyDecision(member: NegotiationMember | null, peer: string): VerificationDecision {
  if (!member) return "indeterminate";
  const { keyType, publicKey } = member;
  if (member.claim !== peer || (keyType != null && keyType !== "ed25519") ||
      (publicKey != null && (!(publicKey instanceof Uint8Array) || publicKey.length !== 32 ||
        Buffer.from(publicKey).toString("hex") !== claimKey(peer)))) return "fail";
  return keyType && publicKey ? "pass" : "indeterminate";
}

function checkAuthority(channelId: string, authority: Authority): VerificationDecision {
  const { opening, peer } = authority;
  if (opening && opening.channelId !== channelId) return "fail";
  const pinned = keyDecision(opening, peer);
  if (pinned === "fail") return "fail";
  const live = authority.current?.();
  const current = keyDecision(live, peer);
  if (live?.revoked === true || current === "fail") return "fail";
  return pinned === "pass" && current === "pass" && live?.revoked === false ? "pass" : "indeterminate";
}

type Verdict =
  | { decision: "error" | "indeterminate" | "fail"; receipt?: never }
  | { decision: "pass" | "fail"; receipt: Receipt };

function verifyReceipt(bytes: Uint8Array, sent: Target | null, authority: Authority): Verdict {
  const receipt = parseReceipt(bytes);
  if (!receipt) return { decision: "error" };
  if (!sent || !validTarget(sent) || receipt.channelId !== sent.channelId || receipt.sequence !== sent.sequence ||
      receipt.receiver !== authority.peer || receipt.signature.signer !== authority.peer ||
      receipt.signature.algorithm !== "ed25519") return { decision: "fail" };
  const decision = checkAuthority(receipt.channelId, authority);
  if (decision !== "pass") return { decision };
  if (!verifies(receipt)) return { decision: "fail" };
  // Only an authenticated receipt can supply evidence of a conflicting hash.
  return { decision: receipt.messageHash === sent.messageHash ? "pass" : "fail", receipt };
}

type ReceiptRead =
  | (Verdict & { verifiedAt: number })
  | { decision: "indeterminate"; verifiedAt: null; receipt?: never }
  | { decision: "fail"; verifiedAt: null; receipt: Receipt };

export function readReceipt(bytes: Uint8Array, sent: Target | null, authority: Authority): ReceiptRead {
  let verdict: Verdict | undefined;
  try {
    verdict = verifyReceipt(bytes, sent, authority);
    const verifiedAt = authority.nowMs();
    if (isUint(verifiedAt)) return { ...verdict, verifiedAt };
  } catch {
    // An unavailable reader or clock cannot establish timely proof.
  }
  if (verdict?.decision === "fail" && verdict.receipt) {
    return { decision: "fail", receipt: verdict.receipt, verifiedAt: null };
  }
  return { decision: "indeterminate", verifiedAt: null };
}
