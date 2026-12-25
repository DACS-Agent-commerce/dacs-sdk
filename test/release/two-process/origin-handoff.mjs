// The Listing reader and the installed driver each bind one origin: the signed Listing binds the seller's, the buyer's config its own.
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { assertUntouched } from "./startup-checks.mjs";

const OTHER = "https://other.example.invalid";

/** Every changed driver input ends the installed driver before its store, wallet or approval channel is used. */
export async function assertOriginHandoff(h) {
  const { record } = await h.readListing(), input = { ...h.input, listing: record }, three = { ...input };
  delete three.buyerPublicOrigin;
  assert.notEqual(input.sellerOrigin, input.buyerPublicOrigin);
  assert.deepEqual([record.endpoint, record.seller], [input.sellerOrigin, h.input.listing.seller]);
  for (const [changes, code] of [[{ publicOrigin: OTHER }, "listing_endpoint_mismatch"], [{ publicOrigin: OTHER + "/" }, "listing_input_invalid"],
    [{ pinnedIdentity: "0".repeat(64) }, "listing_identity_mismatch"], [{ listingId: "other-report" }, "listing_not_found"]]) {
    assert.equal((await h.readListing(changes)).code, code, JSON.stringify(changes));
  }
  const found = {};
  for (const [name, changed] of Object.entries({ "other seller origin": { ...input, sellerOrigin: OTHER }, "other Listing origin": { ...input, listing: { ...record, endpoint: OTHER } },
    "origin with a path": { ...input, sellerOrigin: input.sellerOrigin + "/", listing: { ...record, endpoint: input.sellerOrigin + "/" } },
    "no buyer origin": three, "one key more": { ...input, authority: "production" }, "other buyer origin": { ...input, buyerPublicOrigin: OTHER } })) {
    const child = h.startClient({ input: changed }), { exitCode, stderr, stdout } = await child.finished;
    found[name] = exitCode + " " + (/(driver_input_invalid|client_config_invalid)/.exec(stderr + stdout)?.[0] ?? stderr);
    await assertUntouched(h, child);
  }
  const invalid = "2 driver_input_invalid";
  assert.deepEqual(found, { "other seller origin": invalid, "other Listing origin": invalid, "origin with a path": invalid, "no buyer origin": invalid, "one key more": invalid,
    "other buyer origin": "1 client_config_invalid" });
  assert.deepEqual(readdirSync(h.buyerStore), []);
  return input;
}
