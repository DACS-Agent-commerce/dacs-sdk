import { describe, expect, test } from "vitest";

import { assertNewListingText } from "../../src/agent/newListingText.js";
import type { ListingDraft } from "../../src/artifacts/types.js";
import {
  listingAddress,
  logicalToStorageProgramName,
} from "../../src/canonical/index.js";

const SELLER = `did:demos:agent:${"ab".repeat(32)}`;
const refused = { code: "canonical.combining_mark_limit" };

const draft = (listingId: string, listingVersion: number) =>
  ({
    listingId,
    listingVersion,
    seller: { identity: { presentedBy: SELLER } },
    offering: { title: "\u0315".repeat(31) },
  }) as unknown as ListingDraft;

/** The anchor the wallet's publication of `listing` left. */
const anchorOf = (listing: ListingDraft) => ({
  address: `stor-${listing.listingVersion}`,
  programName: logicalToStorageProgramName(
    listingAddress(
      SELLER,
      listing.listingId.normalize("NFC"),
      listing.listingVersion,
    ),
  ),
  value: { ...listing, signature: { value: "TEST" } } as Record<
    string,
    unknown
  >,
});

/** A wallet's own-anchor scan over `anchors`, with the names it was asked for. */
function history(...anchors: ReturnType<typeof anchorOf>[]) {
  const asked: string[] = [];
  return {
    asked,
    scan: async (prefix: string) => {
      asked.push(prefix);
      return {
        status: "ok" as const,
        anchors: anchors.filter((anchor) =>
          anchor.programName.startsWith(prefix),
        ),
      };
    },
  };
}

describe("assertNewListingText", () => {
  test("finds the version among longer version numbers", async () => {
    const { scan } = history(anchorOf(draft("item", 10)), anchorOf(draft("item", 1)));
    await expect(assertNewListingText(draft("item", 1), scan)).resolves.toBe(undefined);
    await expect(assertNewListingText(draft("item", 2), scan)).rejects.toMatchObject(refused);
  });

  test("looks an id up in the spelling its publication has", async () => {
    const composed = "caf\u00e9", decomposed = "cafe\u0301", over = "\u0315".repeat(31);
    for (const id of [composed, decomposed, over]) {
      const { scan } = history(anchorOf(draft(id, 1)));
      await expect(assertNewListingText(draft(id, 1), scan)).resolves.toBe(undefined);
    }
  });

  test("reads no history for text within the limit or a draft without an address", async () => {
    const { asked, scan } = history();
    const short = { ...draft("item", 1), offering: { title: "\u0315".repeat(30) } };
    await assertNewListingText(short as unknown as ListingDraft, scan);
    for (const part of [{ seller: undefined }, { listingId: 1 }, { listingVersion: 0 }]) {
      const broken = { ...draft("item", 1), ...part } as unknown as ListingDraft;
      await expect(assertNewListingText(broken, scan)).rejects.toMatchObject(refused);
    }
    expect(asked).toEqual([]);
  });
});
