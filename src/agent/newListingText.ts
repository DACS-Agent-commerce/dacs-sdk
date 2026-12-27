import type { ListingDraft } from "../artifacts/types.js";
import {
  assertCombiningMarkLimit,
  assertNewText,
} from "../canonical/combining.js";
import {
  contentHash,
  listingAddress,
  logicalToStorageProgramName,
} from "../canonical/index.js";
import { SubstrateError } from "../errors.js";
import type { PublishListingDeps } from "./publishListingCore.js";

// A publication spells its id in NFC. An id over the limit is looked up as written.
function publishedId(listingId: string): string {
  try {
    assertCombiningMarkLimit(listingId);
  } catch {
    return listingId;
  }
  return listingId.normalize("NFC");
}

function publicationName(listing: ListingDraft): string | null {
  const presentedBy: unknown = listing.seller?.identity?.presentedBy;
  const { listingId, listingVersion } = listing;
  if (
    typeof presentedBy !== "string" ||
    typeof listingId !== "string" ||
    !Number.isSafeInteger(listingVersion) ||
    listingVersion < 1
  ) {
    return null;
  }
  return logicalToStorageProgramName(
    listingAddress(presentedBy, publishedId(listingId), listingVersion),
  );
}

/**
 * Applies the combining-mark limit to a Listing draft, unless the wallet's own
 * anchors already hold that version with the same content: a repeat finishes
 * the publication. New text is refused before it is normalized, and an
 * unreadable history proves nothing, so the draft is refused then as well.
 */
export async function assertNewListingText(
  listing: ListingDraft,
  scanOwnAnchorsByNamePrefix: PublishListingDeps["scanOwnAnchorsByNamePrefix"],
): Promise<void> {
  try {
    assertNewText(listing);
  } catch (limit) {
    const name = publicationName(listing);
    if (name === null) throw limit;
    const scan = await scanOwnAnchorsByNamePrefix(name);
    if (scan.status === "indeterminate") {
      throw new SubstrateError(
        `listing version history lookup was indeterminate (${scan.reason})`,
        { cause: limit },
      );
    }
    const held = scan.anchors.find((anchor) => anchor.programName === name);
    if (
      held === undefined ||
      contentHash(held.value) !==
        contentHash(listing as unknown as Record<string, unknown>)
    ) {
      throw limit;
    }
  }
}
