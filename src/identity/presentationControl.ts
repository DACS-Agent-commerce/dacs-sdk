import type { IdentityBundle } from "../artifacts/types.js";
import { isCanonicalBase64Url } from "../artifacts/signaturePredicates.js";
import { isIdentityBundle } from "../artifacts/validators.js";
import { ed25519Verify, publicKeyFromRaw } from "../crypto/ed25519Verify.js";
import { DacsError } from "../errors.js";
import { PLACEHOLDER_SIGNATURE_VALUE, signingBytesFor } from "../ingress/v1/signing/record-signing-bytes.js";
import { isRecord } from "../internal/isRecord.js";
import { parseCanonicalClaimReference, type CanonicalClaimReferenceParts } from "./claimReference.js";
import { CONTROL_PROVED, isSupportedKind, type Challenge, type Evaluation } from "./presentationContract.js";

/** Why a presentation is refused, in the order the checks run. For the evaluator's own records. */
export type PresentationRefusal =
  | "malformed" | "unsupported-kind" | "other-nonce" | "wrong-presenter" | "claim-unreadable"
  | "signature-not-listed" | "presenter-listed-twice" | "signature-malformed" | "signature-wrong" | "not-controlled";

/**
 * What a good presentation shows about one claim:
 * - "control proved": the key written in the claim signed the bundle;
 * - "present": a registered kind of claim that the signed bundle lists. Nothing else is shown about it;
 * - "unverified": a kind this SDK does not know. It is kept as written and fulfils no requirement.
 */
export type ClaimStanding = typeof CONTROL_PROVED | "present" | "unverified";

export interface JudgedClaim { readonly ref: string; readonly standing: ClaimStanding }

/** On success, one entry for each claim of the bundle, in the bundle's order. */
export type PresentationCheck =
  | { readonly ok: true; readonly claims: readonly JudgedClaim[] }
  | { readonly ok: false; readonly refusal: PresentationRefusal };

const HEX_SIGNATURE = /^(0x)?[0-9a-f]+$/i;
const KEY_HEX = /^[0-9a-f]{64}$/;
const DEMOS_AGENT_KEY = /^demos:agent:([0-9a-f]{64})$/;

const refuse = (refusal: PresentationRefusal): PresentationCheck => ({ ok: false, refusal });
const partsKey = (parts: CanonicalClaimReferenceParts): string => `${parts.identity.scheme}\0${parts.identity.identifier}`;

/**
 * The Ed25519 key written in a claim, or null when the claim has none.
 *
 * For `key:` this is the Standard's rule. For `did:demos:agent:` it is this SDK's own exception: the DACS Standard
 * does not say that a signature controls that claim. Show "control proved" and never call it conformance.
 */
function writtenKey(parts: CanonicalClaimReferenceParts): Uint8Array | null {
  if (parts.identity.scheme === "did") {
    const match = DEMOS_AGENT_KEY.exec(parts.identity.identifier);
    return match ? Buffer.from(match[1]!, "hex") : null;
  }
  if (parts.identity.scheme === "key" && KEY_HEX.test(parts.identity.identifier)) return Buffer.from(parts.identity.identifier, "hex");
  return null;
}

export function presentationSignedBytes(bundle: Readonly<Omit<IdentityBundle, "presentation">>): Uint8Array {
  const input = signingBytesFor(bundle, "IdentityBundle", (value) => {
    if (!isRecord(value)) return false;
    if (Object.hasOwn(value, "presentation")) return isIdentityBundle(value);
    // Validate an unsigned draft without adding a presentation to its signed scope.
    return isIdentityBundle({
      ...value,
      presentation: { kind: "per-claim", signatures: [{ ref: value.presentedBy, signature: PLACEHOLDER_SIGNATURE_VALUE }] },
    });
  });
  if (!input.ok) throw new DacsError(`identity bundle cannot be signed (${input.error.code})`, { code: "schema.invalid_field" });
  return input.value.bytes;
}

export function checkPresentation(
  bundle: unknown,
  challenge: Pick<Challenge, "nonce"> & { readonly for: Pick<Evaluation, "subject"> },
): PresentationCheck {
  if (!isIdentityBundle(bundle)) return refuse("malformed");
  let message: Uint8Array;
  try { message = presentationSignedBytes(bundle); } catch { return refuse("malformed"); }
  // Only `per-claim` is read. This is a limit of this SDK, not a reading of the Standard, where all four kinds are valid.
  if (!isSupportedKind(bundle) || bundle.presentation.kind !== "per-claim") return refuse("unsupported-kind");
  if (!bundle.sessionNonce || bundle.sessionNonce !== challenge.nonce) return refuse("other-nonce");
  const parsedCache = new Map<string, CanonicalClaimReferenceParts | null>();
  const parseClaim = (ref: string): CanonicalClaimReferenceParts | null => {
    const cached = parsedCache.get(ref);
    if (cached !== undefined) return cached;
    const parts = parseCanonicalClaimReference(ref);
    parsedCache.set(ref, parts);
    return parts;
  };
  const presenter = parseClaim(bundle.presentedBy);
  const subject = parseClaim(challenge.for.subject);
  if (presenter === null || subject === null || partsKey(presenter) !== partsKey(subject)) return refuse("wrong-presenter");
  const presenterKey = partsKey(presenter);
  const parsedClaims: { readonly parts: CanonicalClaimReferenceParts; readonly key: string }[] = [];
  const listed = new Set<string>();
  let presenterCount = 0;
  for (const claim of bundle.claims) {
    const parts = parseClaim(claim.ref);
    if (parts === null) return refuse("claim-unreadable");
    const key = partsKey(parts);
    parsedClaims.push({ parts, key });
    listed.add(key);
    if (key === presenterKey) presenterCount += 1;
  }
  const parsedSignatures: { readonly parts: CanonicalClaimReferenceParts; readonly key: string; readonly signature: string }[] = [];
  for (const entry of bundle.presentation.signatures) {
    const parts = parseClaim(entry.ref);
    if (parts === null) return refuse("claim-unreadable");
    parsedSignatures.push({ parts, key: partsKey(parts), signature: entry.signature });
  }
  if (parsedSignatures.some((entry) => !listed.has(entry.key))) return refuse("signature-not-listed");
  if (presenterCount !== 1) return refuse("presenter-listed-twice");
  for (const entry of parsedSignatures) {
    if (!isCanonicalBase64Url(entry.signature)) return refuse("signature-malformed");
    if (HEX_SIGNATURE.test(entry.signature)) return refuse("signature-malformed");
  }
  const verified = new Set<string>();
  for (const entry of parsedSignatures) {
    const raw = writtenKey(entry.parts);
    if (raw === null) continue;
    let ok: boolean;
    try { ok = ed25519Verify(message, Buffer.from(entry.signature, "base64url"), publicKeyFromRaw(raw)); } catch { ok = false; }
    if (!ok) return refuse("signature-wrong");
    verified.add(entry.key);
  }
  if (!verified.has(presenterKey)) return refuse("not-controlled");
  const claims: JudgedClaim[] = parsedClaims.map(({ parts, key }) => {
    if (verified.has(key)) return { ref: parts.reference, standing: CONTROL_PROVED };
    if (parts.schemeStatus === "unknown") return { ref: parts.reference, standing: "unverified" };
    return { ref: parts.reference, standing: "present" };
  });
  return { ok: true, claims };
}
