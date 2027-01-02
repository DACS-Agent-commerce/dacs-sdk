import type { AgreementSignature } from "../artifacts/types.js";
import { canonicalize, sha256Hex } from "../canonical/index.js";
import { admitRawJson, copyRawBytes, RawJsonAdmissionError } from "../canonical/rawJson.js";
import { ed25519Verify, publicKeyFromRaw } from "../crypto/ed25519Verify.js";
import { canonicalDemosAgentPublicKey } from "../identity/demos.js";
import {
  rfqLifecyclePacketId,
  type RfqLifecycleAgreementContributionPacket,
  type RfqLifecycleAgreementProposalPacket,
} from "./durableRfqLifecycle.js";
import {
  finalizeFixedPriceAgreementContributions, fixedPriceAgreementSignedBytes,
  type FixedPriceAgreementContributionVerifier as Verifier,
  type FixedPriceAgreementSigningPlan as Plan,
} from "./fixedPriceExchange.js";

export type MismatchEvidence = {
  kind: "malformed-complete";
  bytes: Uint8Array;
  label: string;
  observedAt: number;
  terminalCause: "agreement";
  saveOnceBeforeEnding: true;
  alreadySaved: boolean;
  requireSellerSender: true;
  noDirectEffects: true;
};
export type Conversion<T> = { ok: true; value: T; refusalOnly?: true } | { ok: false; code: string; evidence?: MismatchEvidence };
export const refuse = (code: string) => ({ ok: false as const, code });
const limits = { maxBytes: 16_380 };

/** Bound the containers before admitting JSON, including escaped quotes inside text. */
export function readDirectInner(input: Uint8Array, rfq = false): Conversion<unknown> {
  try {
    const bytes = copyRawBytes(input, limits);
    let quoted = false, escaped = false, depth = 0;
    for (const byte of bytes) {
      if (escaped) escaped = false;
      else if (quoted && byte === 92) escaped = true;
      else if (byte === 34) quoted = !quoted;
      else if (!quoted && (byte === 91 || byte === 123)) {
        if (++depth > 16) return refuse("size");
      } else if (!quoted && (byte === 93 || byte === 125)) depth--;
    }
    const value = admitRawJson(bytes, limits);
    return Buffer.from(canonicalize(value)).equals(bytes) ? { ok: true, value } : refuse("agreement");
  } catch (error) {
    if (rfq && !(error instanceof RawJsonAdmissionError)) return refuse("unknown");
    return refuse(error instanceof RawJsonAdmissionError && error.code === "BYTE-LIMIT-EXCEEDED" ? "size" : "agreement");
  }
}

function contribution(plan: Plan, signature: AgreementSignature, role: "buyer" | "seller") {
  const { party, algorithm, value } = signature;
  const body = { contributionVersion: "1" as const, planHash: plan.planHash, role, party,
    signature: { party, algorithm, value } };
  return { ...body, contributionHash: sha256Hex(canonicalize(body)) };
}

interface Exchange {
  proposal: RfqLifecycleAgreementProposalPacket;
  response?: RfqLifecycleAgreementContributionPacket;
  inner: { directVersion: "1"; channelId: string; kind: "propose" | "complete";
    agreement: Plan["draft"] & { signatures: AgreementSignature[] } };
}

/** Rebuild both local packets and the only bytes allowed on the channel from the checked plan. */
export function agreementPackets(plan: Plan, signatures: AgreementSignature[],
  channelId = plan.draft.derivedFromChannel!.subnet): Exchange {
  const base = { packetVersion: "1" as const, jobId: plan.draft.jobId, channelId };
  const buyer = plan.requiredSigners[0]!.party, seller = plan.requiredSigners[1]!.party;
  const buyerContribution = contribution(plan, signatures[0]!, "buyer");
  const first = { ...base, sender: buyer, recipient: seller, kind: "agreement-proposal" as const, plan, buyerContribution };
  const proposal = { ...first, packetId: rfqLifecyclePacketId(first) };
  const inner = { directVersion: "1" as const, channelId,
    agreement: { ...plan.draft, signatures: [buyerContribution.signature] } };
  if (signatures.length === 1) return { proposal, inner: { ...inner, kind: "propose" } };
  const sellerContribution = contribution(plan, signatures[1]!, "seller");
  const last = { ...base, sender: seller, recipient: buyer, kind: "agreement-contribution" as const, sellerContribution };
  inner.agreement.signatures.push(sellerContribution.signature);
  return { proposal, response: { ...last, packetId: rfqLifecyclePacketId(last) }, inner: { ...inner, kind: "complete" } };
}

export async function verifyDirectExchange(exchange: Exchange, verify: Verifier): Promise<Conversion<true>> {
  const { proposal: { plan, buyerContribution }, response, inner } = exchange;
  let failure = "agreement";
  const check: Verifier = async input => {
    const { party, algorithm, value, signedBytes } = input;
    const key = canonicalDemosAgentPublicKey(party);
    const signature = Buffer.from(value, "base64url");
    if (algorithm !== "ed25519" || !key || signature.length !== 64 || signature.toString("base64url") !== value ||
        !ed25519Verify(signedBytes, signature, publicKeyFromRaw(key))) return "invalid";
    failure = "proof";
    const verdict = await Reflect.apply(verify, Object.freeze({}), [Object.freeze(input)]);
    if (verdict === "valid" || verdict === "invalid") failure = "agreement";
    return verdict;
  };
  try {
    if (!response) {
      const { signature } = buyerContribution;
      if (buyerContribution.planHash !== plan.planHash ||
          canonicalize(buyerContribution) !== canonicalize(contribution(plan, signature, "buyer")) ||
          signature.party !== plan.requiredSigners[0]!.party ||
          await check({ role: "buyer", ...signature, signedBytes: fixedPriceAgreementSignedBytes(plan) }) !== "valid") {
        return refuse(failure);
      }
    } else {
      const final = await finalizeFixedPriceAgreementContributions(plan, [buyerContribution, response.sellerContribution], check);
      if (canonicalize(final) !== canonicalize(inner.agreement)) return refuse("agreement");
    }
    return { ok: true, value: true };
  } catch {
    return refuse(failure);
  }
}
