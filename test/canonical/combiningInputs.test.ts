import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { isNfc, normalizeNfc, tryNormalizeNfc } from "../../src/canonical/combining.js";
import { assertNewListingText } from "../../src/agent/newListingText.js";
import { isIdentityBundle, isListingDraft } from "../../src/artifacts/validators.js";
import {
  createDurableRfqLifecycleClient,
  createFixedPriceAgreementSignatureContribution,
  createFixedPriceAgreementSigningPlan,
} from "../../src/negotiate/index.js";
import { validateStoredState } from "../../src/negotiate/rfq.js";
import { agreementOf } from "../support/negotiationApproval.js";
import { agreedTalk } from "../support/negotiationConnection.js";
import { NOW, openTalk } from "../support/negotiationTalk.js";
import * as wire from "../../src/wire/index.js";
import { fixtureBinder } from "../wire/authorityFixture.js";

// Phase 1 bounds the marks in every text it normalizes. TP-1 bounds only new text; the last case shows it.
const revision = vi.hoisted(() => ({ phaseOneWire: true }));
vi.mock("../../src/wire/revision.js", () => revision);
afterEach(() => { revision.phaseOneWire = true; });

const text = (length: number) => "x" + "\u0300".repeat(length);

it("refuses a long run in a new listing title and still reads a retained one", async () => {
  const file = "vendor/DACS-Standard/conformance/vectors/security/listing-preserve-unknown-v0.1.json";
  const { listing } = JSON.parse(readFileSync(file, "utf8")).fixtures["listing-with-inert-extension"];
  delete listing.signature;
  const publishNew = () => assertNewListingText(listing, async () => ({ status: "ok", anchors: [] }));
  listing.offering.title = text(30);
  expect(isListingDraft(listing)).toBe(true);
  await expect(publishNew()).resolves.toBeUndefined();
  // The shape check also reads Listings published before the limit; only new text is refused.
  listing.offering.title = text(31);
  expect(isListingDraft(listing)).toBe(true);
  await expect(publishNew()).rejects.toMatchObject({ code: "canonical.combining_mark_limit" });
  // A retained title keeps its limit of 200 characters.
  listing.offering.title = text(200);
  expect(isListingDraft(listing)).toBe(false);
});

it("returns false for an identity bundle with a long claim run", () => {
  const bundle = (ref: string) => ({
    bundleVersion: "1", presentedAt: 1, presentedBy: ref, claims: [{ ref }],
    presentation: { kind: "per-claim", signatures: [{ ref, signature: "" }] },
  });
  expect(isIdentityBundle(bundle("did:example:" + text(30)))).toBe(true);
  expect(isIdentityBundle(bundle("did:example:" + text(31)))).toBe(false);
});

it("returns the wire JSON refusal for an envelope with a long run", async () => {
  const binding = await fixtureBinder(wire)({
    record: wire.TP1_APPROVED_IDENTITY_RECORD,
    local: { endpoint: "https://rpc.fixture.invalid/", transportAuthority: "test", connectionId: "fixture" },
  });
  const envelope = { payload: { buyer: text(31) }, signature: "" };
  const header = Buffer.from(JSON.stringify(envelope)).toString("base64url");
  await expect(wire.openWireEnvelope(header, "request", {
    binding, local: binding.local, purchaseProfile: binding.profile,
  })).rejects.toMatchObject({ status: 401, code: "wire_json_rejected" });
});

it("bounds combining marks in the buyer's RFQ signer name", async () => {
  const { buyer } = await openTalk();
  const client = (party: string) => createDurableRfqLifecycleClient({
    ...buyer.options, agreementSigner: { ...buyer.options.agreementSigner, party },
  });
  expect(() => client(text(30))).not.toThrow();
  expect(() => client(text(31))).toThrow("RFQ agreement signer is malformed");
});

it("checks the fixed-price signer name before matching the party", async () => {
  const { buyer } = await agreedTalk();
  const plan = createFixedPriceAgreementSigningPlan(agreementOf(await buyer.record(), NOW));
  const sign = vi.fn(() => new Uint8Array(64));
  const contribute = (party: string) =>
    createFixedPriceAgreementSignatureContribution(plan, "buyer", { party, algorithm: "ed25519", sign });
  await expect(contribute(text(30))).rejects.toThrow("signer does not own that role");
  await expect(contribute(text(31))).rejects.toThrow("signer identity or algorithm is malformed");
  expect(sign).not.toHaveBeenCalled();
});

it("bounds combining marks in a stored RFQ channel name", async () => {
  const { buyer } = await openTalk();
  const { session } = await buyer.record();
  expect(validateStoredState({ ...session, channelId: text(30) })).toBe(true);
  expect(validateStoredState({ ...session, channelId: text(31) })).toBe(false);
});

it("normalizes a long run of an ordinary order as in Phase 0", async () => {
  const { buyer } = await openTalk();
  const { session } = await buyer.record();
  revision.phaseOneWire = false;
  const long = "e" + "\u0301".repeat(200);
  expect(normalizeNfc(long)).toBe(long.normalize("NFC"));
  expect(tryNormalizeNfc(long)).toBe(long.normalize("NFC"));
  expect([isNfc(long), isNfc(text(200))]).toEqual([false, true]);
  expect(validateStoredState({ ...session, channelId: text(31) })).toBe(true);
});
