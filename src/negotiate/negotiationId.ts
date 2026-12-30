/**
 * The identifier of one price negotiation. Each side works it out from its own
 * checked data and compares; neither takes it over from the other.
 */
import type { ListingPin } from "../artifacts/types.js";
import { sha256Hex } from "../canonical/hash.js";
import { canonicalize } from "../canonical/jcs.js";
import { DacsError } from "../errors.js";
import { hash, is } from "../internal/schema.js";

const CHANNEL_ID_LABEL = "dacs-x-channel-id:v1:";

export interface NegotiationSeed {
  readonly jobId: string;
  readonly listingRef: ListingPin;
  /** Main claims of the two parties, from the finished checks of each other. */
  readonly buyer: string;
  readonly seller: string;
  /** One fresh value from each side: 64 lowercase hex characters. */
  readonly buyerNonce: string;
  readonly sellerNonce: string;
}

/** The `channelId` that belongs to exactly this job, Listing, pair of parties and pair of fresh values. */
export function negotiationChannelId(seed: NegotiationSeed): string {
  const { jobId, listingRef, buyer, seller, buyerNonce, sellerNonce } = seed;
  if (!is(hash(), buyerNonce) || !is(hash(), sellerNonce)) {
    throw new DacsError("a negotiation needs one fresh value of 64 lowercase hex characters from each side");
  }
  const { listingId, version, contentHash } = listingRef;
  const material = canonicalize({
    channelSeedVersion: "1",
    jobId,
    listingRef: { listingId, version, contentHash },
    buyer,
    seller,
    buyerNonce,
    sellerNonce,
  });
  return sha256Hex(CHANNEL_ID_LABEL + sha256Hex(material));
}
