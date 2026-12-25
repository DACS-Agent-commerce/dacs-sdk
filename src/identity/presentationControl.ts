import type { IdentityBundle } from "../artifacts/types.js";
import { isCanonicalBase64Url } from "../artifacts/signaturePredicates.js";
import { isIdentityBundle } from "../artifacts/validators.js";
import { ed25519Verify, publicKeyFromRaw } from "../crypto/ed25519Verify.js";
import { signedBytes } from "../crypto/signedBytes.js";
import { identityBundleHash } from "./bundle.js";
import { isCanonicalClaimReference, parseCanonicalClaimReference, sameCanonicalClaimIdentity } from "./claimReference.js";
import { canonicalDemosAgentPublicKey } from "./demos.js";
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

const PRESENTATION_SEPARATOR = "dacs-bundle-presentation:v1:";
const HEX_SIGNATURE = /^(0x)?[0-9a-f]+$/i;
const KEY_HEX = /^[0-9a-f]{64}$/;

const refuse = (refusal: PresentationRefusal): PresentationCheck => ({ ok: false, refusal });
const claimKey = (ref: string): string | null => {
  const parts = parseCanonicalClaimReference(ref);
  return parts ? `${parts.identity.scheme}\0${parts.identity.identifier}` : null;
};

/**
 * The Ed25519 key written in a claim, or null when the claim has none.
 *
 * For `key:` this is the Standard's rule. For `did:demos:agent:` it is this SDK's own exception: the DACS Standard
 * does not say that a signature controls that claim. Show "control proved" and never call it conformance.
 */
function writtenKey(claim: string): Uint8Array | null {
  const agentKey = canonicalDemosAgentPublicKey(claim);
  if (agentKey !== null) return agentKey;
  const parts = parseCanonicalClaimReference(claim);
  if (parts?.identity.scheme === "key" && KEY_HEX.test(parts.identity.identifier)) return Buffer.from(parts.identity.identifier, "hex");
  return null;
}

export function presentationSignedBytes(bundle: Readonly<Omit<IdentityBundle, "presentation">>): Uint8Array {
  return signedBytes(PRESENTATION_SEPARATOR, identityBundleHash(bundle as IdentityBundle));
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
  if (bundle.sessionNonce !== challenge.nonce) return refuse("other-nonce");
  if (!sameCanonicalClaimIdentity(bundle.presentedBy, challenge.for.subject)) return refuse("wrong-presenter");
  if (bundle.claims.some((claim) => !isCanonicalClaimReference(claim.ref))) return refuse("claim-unreadable");
  if (bundle.presentation.signatures.some((entry) => !isCanonicalClaimReference(entry.ref))) return refuse("claim-unreadable");
  if (bundle.presentation.signatures.some((entry) => !bundle.claims.some((claim) => sameCanonicalClaimIdentity(claim.ref, entry.ref)))) return refuse("signature-not-listed");
  if (bundle.claims.filter((claim) => sameCanonicalClaimIdentity(claim.ref, bundle.presentedBy)).length !== 1) return refuse("presenter-listed-twice");
  for (const entry of bundle.presentation.signatures) {
    if (!isCanonicalBase64Url(entry.signature)) return refuse("signature-malformed");
    if (HEX_SIGNATURE.test(entry.signature)) return refuse("signature-malformed");
  }
  const verified = new Set<string>();
  for (const entry of bundle.presentation.signatures) {
    const raw = writtenKey(entry.ref);
    if (raw === null) continue;
    let ok: boolean;
    try { ok = ed25519Verify(message, Buffer.from(entry.signature, "base64url"), publicKeyFromRaw(raw)); } catch { ok = false; }
    if (!ok) return refuse("signature-wrong");
    const id = claimKey(entry.ref);
    if (id !== null) verified.add(id);
  }
  const presenterId = claimKey(bundle.presentedBy);
  if (presenterId === null || !verified.has(presenterId)) return refuse("not-controlled");
  const claims: JudgedClaim[] = bundle.claims.map((claim) => {
    const parts = parseCanonicalClaimReference(claim.ref)!;
    const id = `${parts.identity.scheme}\0${parts.identity.identifier}`;
    if (verified.has(id)) return { ref: claim.ref, standing: CONTROL_PROVED };
    if (parts.schemeStatus === "unknown") return { ref: claim.ref, standing: "unverified" };
    return { ref: claim.ref, standing: "present" };
  });
  return { ok: true, claims };
}
