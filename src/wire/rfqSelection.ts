import type { ListingPin } from "../artifacts/types.js";
import { contentHash } from "../canonical/hash.js";
import { hash, is, literal, object, refine, string, type Infer } from "../internal/schema.js";
import { isCanonicalJobId } from "../negotiate/jobId.js";
import { isListingPin, isRecord, ownedOrNothing, sameCanonical } from "./fields.js";

export const RFQ_INITIATOR = literal("buyer");
export const LIST_PRICE_ENABLED = false;
export const AMOUNT = /^(0|[1-9][0-9]{0,17})(\.[0-9]{0,8}[1-9])?$/;

const CHOICE = object({
  choiceId: hash(),
  jobId: refine(isCanonicalJobId),
  listingRef: refine(isListingPin),
  pattern: literal("fixed-price"),
  price: object({ currency: literal("DEM"), amount: string({ pattern: AMOUNT }) }),
});

export type ListPriceChoice = Infer<typeof CHOICE>;

/** Inspect only an owned JSON snapshot. Permission belongs to the first RFQ step. */
export function fallbackPermission(listing: Record<string, unknown>): boolean | "invalid" {
  const first: unknown = Object.hasOwn(listing, "pipeline") && Array.isArray(listing.pipeline) ? listing.pipeline[0] : undefined;
  const parameters = isRecord(first) && first.kind === "negotiate-rfq" && Object.hasOwn(first, "parameters") && isRecord(first.parameters)
    ? first.parameters : undefined;
  const pending: object[] = [listing];
  for (const record of pending) {
    if (Object.hasOwn(record, "fixedPriceFallback") && record !== parameters) return "invalid";
    for (const value of Object.values(record)) {
      if (value !== null && typeof value === "object") pending.push(value);
    }
  }
  if (!parameters || !Object.hasOwn(parameters, "fixedPriceFallback")) return false;
  const flag = parameters.fixedPriceFallback;
  return typeof flag === "boolean" ? flag : "invalid";
}

/** The centre is supplied only for a permitted, verified range. */
export function checkListPriceChoice(
  supplied: unknown, pin: ListingPin, centre: string | undefined,
): ListPriceChoice | "invalid" | "denied" | "changed" {
  const choice = ownedOrNothing(supplied);
  if (!is(CHOICE, choice) || choice.price.amount === "0") return "invalid";
  if (centre === undefined) return "denied";
  const binding = {
    jobId: choice.jobId, listingRef: pin, pattern: "fixed-price",
    price: { amount: centre, currency: "DEM" },
  } as const;
  const expected = { choiceId: contentHash(binding), ...binding };
  return sameCanonical(choice, expected) ? expected : "changed";
}
