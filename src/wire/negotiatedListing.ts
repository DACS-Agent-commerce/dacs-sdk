import type { ListingDraft, PricingSpec } from "../artifacts/types.js";
import { isListing } from "../artifacts/validators.js";
import { baseUnits } from "../canonical/decimal.js";
import { contentHash } from "../canonical/hash.js";
import { sameCanonicalClaimIdentity } from "../identity/claimReference.js";
import { canonicalDemosAgentPublicKey } from "../identity/demos.js";
import { integer, is, object, optional, refine } from "../internal/schema.js";
import type { VerifiedListingInput } from "../negotiate/fixedPrice.js";
import { deriveRfqPriceBand, validateRfqProposal } from "../negotiate/rfq.js";
import { TP1_COMMIT_PHASE, isPublicEndpoint } from "./listingProfile.js";
import { isRfqAmount } from "../negotiate/rfqAmount.js";
import { checkListPriceChoice, fallbackPermission, LIST_PRICE_ENABLED, RFQ_INITIATOR, type ListPriceChoice } from "./rfqSelection.js";
import { hasKeys, isListingPin, isRecord, ownedOrNothing } from "./fields.js";

const reasons = {
  verification: ["listing", "The Listing could not be verified."],
  choice: ["invalid", "Choosing the centre price is unavailable."],
  fixedTalk: ["invalid", "A fixed price cannot have a price talk."],
  rangeStep: ["invalid", "A price range needs one RFQ step first."],
  unsupported: ["invalid", "This pricing or purchase sequence is unsupported."],
  storage: ["transcript", "This Listing requires a stored transcript. This app cannot provide one."],
  policy: ["invalid", "This transcript policy is unsupported."],
  turns: ["invalid", "Use buyer first, 2 to 4 turns and 60 to 14,400 seconds per turn, without a subnet or fallback."],
  band: ["listing", "The price range is invalid. Check the centre, percentages and both limits."],
} as const;

type Reason = keyof typeof reasons;
type Code = (typeof reasons)[Reason][0];
type Selection =
  | { kind: "fixed" }
  | { kind: "rfq"; range: { lower: string; upper: string }; initiator: "buyer"; maxTurns: number; timeoutSec: number };
type Result = Selection | { ok: false; code: Code };
type PurchaseResult = Result | { ok: false; code: "denied" | "changed" }
  | (Extract<Selection, { kind: "rfq" }> & { choice: ListPriceChoice });

const RAIL = "demos-native:DEM";
const RFQ_PARAMETERS = object({
  maxTurns: integer({ min: 2, max: 4 }),
  timeoutSec: integer({ min: 60, max: 14_400 }),
  rfqInitiator: optional(RFQ_INITIATOR),
  fixedPriceFallback: optional(refine(value => value === false || (LIST_PRICE_ENABLED && value === true))),
});

function fixedSupported(listing: ListingDraft, pricing: Extract<PricingSpec, { kind: "fixed" }>): boolean {
  if (pricing.price?.currency !== "DEM" || typeof pricing.price.amount !== "string" ||
      !Array.isArray(listing.acceptedRails) || !listing.acceptedRails.some((rail) =>
        rail?.railId === RAIL && (rail.railVersion === undefined || rail.railVersion === 1))) {
    return false;
  }
  return amountOs(pricing.price.amount) !== undefined;
}

export function amountOs(amount: string): string | undefined {
  try {
    const os = baseUnits(amount, 9);
    if (os !== "0" && BigInt(os) <= BigInt(Number.MAX_SAFE_INTEGER)) return os;
  } catch {
    return;
  }
}

function rangeProfile({ pipeline, terms, acceptedRails, seller, offering }: ListingDraft): boolean {
  const [first, commit, pay, delivery] = pipeline;
  const seconds = terms?.deadlineSecAfterCommit;
  return offering.deliverable.kind === "storage-program" && offering.deliverable.accessModel === "public" &&
    isPublicEndpoint(seller.publicEndpoint) && new URL(seller.publicEndpoint).origin === seller.publicEndpoint &&
    (hasKeys(first, ["kind", "parameters"]) || hasKeys(first, ["kind"])) &&
    hasKeys(commit, ["kind"]) && hasKeys(pay, ["kind", "parameters"]) &&
    hasKeys(pay.parameters, ["rail"]) && hasKeys(delivery, ["kind"]) &&
    Array.isArray(acceptedRails) && acceptedRails.length === 1 &&
    hasKeys(acceptedRails[0], ["railId", "railVersion"]) &&
    acceptedRails[0].railId === RAIL && acceptedRails[0].railVersion === 1 &&
    seconds !== undefined && Number.isSafeInteger(seconds) && seconds > 0 && Number.isSafeInteger(seconds * 1000) &&
    (terms.cancellationPolicy === undefined || terms.cancellationPolicy === "pre-commit") &&
    Object.keys(terms).every((key) => ["deadlineSecAfterCommit", "cancellationPolicy", "transcriptDisclosurePolicy"].includes(key));
}

function priceRange(pricing: Extract<PricingSpec, { kind: "negotiable" }>): { lower: string; upper: string } | Reason {
  const { bandCenter, minPct, maxPct } = pricing;
  if (Object.keys(pricing).some((key) => !["kind", "bandCenter", "minPct", "maxPct"].includes(key))) return "unsupported";
  if (!isRecord(bandCenter)) return "band";
  if (Object.keys(bandCenter).some((key) => key !== "amount" && key !== "currency")) return "unsupported";
  if (bandCenter.currency === undefined) return "band";
  if (bandCenter.currency !== "DEM") return "unsupported";
  if (!isRfqAmount(bandCenter.amount)) return "band";
  if (!Number.isFinite(minPct) || minPct < 0 || minPct >= 100 ||
      !Number.isFinite(maxPct) || maxPct < 0 || maxPct > Number.MAX_SAFE_INTEGER) return "band";
  try {
    const { minimum, maximum } = deriveRfqPriceBand(pricing);
    for (const { amount } of [minimum, maximum]) {
      if (!isRfqAmount(amount)) return "band";
      validateRfqProposal({ rfqProposalVersion: "1", price: { amount, currency: "DEM" } }, pricing);
    }
    return { lower: minimum.amount, upper: maximum.amount };
  } catch {
    return "band";
  }
}

function inspect(listing: ListingDraft): Selection | Reason {
  const { pipeline, pricing } = listing ?? {};
  const multiple = Array.isArray(pipeline) && pipeline.slice(1).some((step) =>
    typeof step?.kind === "string" && step.kind.startsWith("negotiate-"));
  const first = Array.isArray(pipeline) && !multiple ? pipeline[0] : undefined;
  if (pricing?.kind === "fixed") {
    if (first?.kind === "negotiate-rfq") return "fixedTalk";
    if (first?.kind !== "negotiate-fixed-price") return "unsupported";
  } else if (pricing?.kind === "negotiable") {
    if (first?.kind !== "negotiate-rfq") return "rangeStep";
  } else {
    return "unsupported";
  }

  if (Object.hasOwn(first, "parameters") && first.parameters === undefined) return "verification";
  const policy = listing.terms?.transcriptDisclosurePolicy;
  if (policy === "encrypted-anchored-required") return "storage";
  if (policy !== undefined && policy !== "none" && policy !== "encrypted-anchored-recommended") return "policy";

  const { title, deliverable } = listing.offering ?? {};
  if (pipeline.length !== 4 || pipeline[1]?.kind !== TP1_COMMIT_PHASE ||
      pipeline[2]?.kind !== "pay-dem" || pipeline[2].parameters?.rail !== RAIL ||
      pipeline[3]?.kind !== "deliver-storage-program" || deliverable?.kind !== "storage-program" ||
      (deliverable.accessModel !== undefined && deliverable.accessModel !== "public") ||
      typeof title !== "string" || title.length < 1 || title.length > 200 ||
      !canonicalDemosAgentPublicKey(listing.seller?.identity?.presentedBy)) return "unsupported";
  if (pricing.kind === "fixed") return fixedSupported(listing, pricing) ? { kind: "fixed" } : "unsupported";
  if (!rangeProfile(listing)) return "unsupported";
  if (!is(RFQ_PARAMETERS, first.parameters)) return "turns";
  const range = priceRange(pricing);
  if (typeof range === "string") return range;
  const { maxTurns, timeoutSec, rfqInitiator = "buyer" } = first.parameters;
  return { kind: "rfq", range, initiator: rfqInitiator, maxTurns, timeoutSec };
}

/** Product terms only. Drafts do not establish seller authority or freshness. */
export function inspectListingTerms(listing: ListingDraft): Result {
  const result = inspect(listing);
  return typeof result === "string" ? { ok: false, code: reasons[result][0] } : result;
}

/** Select from the current reader's verified Listing and its exact pin. */
export function classifyPurchase(verifiedListing: VerifiedListingInput, choice?: unknown): PurchaseResult {
  const input = ownedOrNothing(verifiedListing);
  if (!isRecord(input) || input.disposition !== "verified") return { ok: false, code: "listing" };
  const { listing, pin } = input;
  if (!isRecord(listing) || !isListingPin(pin) ||
      !isRecord(listing.signature) || !isRecord(listing.seller) || !isRecord(listing.seller.identity) ||
      !sameCanonicalClaimIdentity(listing.signature.signer, listing.seller.identity.presentedBy) ||
      pin.listingId !== listing.listingId || pin.version !== listing.listingVersion ||
      pin.contentHash !== contentHash(listing)) return { ok: false, code: "listing" };
  const permission = fallbackPermission(listing);
  if (permission === "invalid") return { ok: false, code: "invalid" };
  if (!isListing(listing)) return { ok: false, code: "listing" };
  const selection = inspectListingTerms(listing);
  if (choice === undefined || !("kind" in selection)) return selection;
  if (selection.kind !== "rfq" || listing.pricing.kind !== "negotiable") return { ok: false, code: "invalid" };
  const checked = checkListPriceChoice(choice, pin, permission ? listing.pricing.bandCenter.amount : undefined);
  return typeof checked === "string" ? { ok: false, code: checked } : { ...selection, choice: checked };
}

/** Local wording for the selection result, without quoting seller-provided text. */
export function listingExplanation(listing: ListingDraft, code: Code | undefined): string {
  if (code === "transcript") return reasons.storage[1];
  const result = inspect(listing);
  if (code === undefined) {
    if (typeof result === "string") return reasons[result][1];
    if (listing.terms?.transcriptDisclosurePolicy === "encrypted-anchored-recommended") {
      return "Transcript storage is recommended. This app keeps the talk private.";
    }
    return result.kind === "rfq" ? "A price talk is needed. No price is agreed." : "";
  }
  if (typeof result === "string" && reasons[result][0] === code) return reasons[result][1];
  return code === "listing" ? reasons.verification[1] : reasons.choice[1];
}
