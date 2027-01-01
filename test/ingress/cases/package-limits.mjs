const bytes = "bytes.raw/exact-max-1mib";
const amount = "amount.read/max-78-digits";
const seller = "sdk-seller";
const client = "sdk-client";

export const PACKAGE_LIMITS = Object.freeze([
  { producer: "sdk-node", caseId: bytes, side: "request", max: 262_144,
    reason: "transport/envelope.ts:45 sets DACS_HTTP_MAX_BODY_BYTES to 256 KiB." },
  { producer: seller, caseId: bytes, side: "request", max: 65_536,
    reason: "dacs/seller-http.mjs:39 sets MAX_BODY to 64 KiB." },
  { producer: seller, caseId: bytes, side: "reply", max: 524_288,
    reason: "dacs/seller-http.mjs:705 uses the 512 KiB reply limit in src/wire/routes.ts:143." },
  { producer: seller, caseId: amount, max: "9".repeat(69) + ".999999999", over: "1" + "0".repeat(69),
    reason: "dacs/listing.mjs:122 limits DEM to 78 digits in OS (dacs/chain.mjs:8), with nine decimal places." },
  { producer: client, caseId: amount, max: "9007199.254740991", over: "9007199.254740992",
    reason: "dacs/listing.mjs:104 limits DEM to 9007199254740991 OS (dacs/chain.mjs:39)." },
].map(Object.freeze));

// These pairs exercise package limits outside the shared manifest.
export const PACKAGE_BOUNDARIES = Object.freeze(PACKAGE_LIMITS.flatMap(({ producer, side, max, over, reason }) => {
  const rule = side ? "bytes.raw" : "amount.read";
  return [
    { producer, side, rule, id: rule + "/at-limit", value: max, expected: "accepted", reason },
    { producer, side, rule, id: rule + "/over-limit", value: side ? max + 1 : over, expected: "refused", reason },
  ];
}).map(Object.freeze));

function refusal(producer, caseId, cause, reason, code) {
  return { producer, caseId, reason, outcome: "refused", cause, canonicalSha256: null, code };
}

const objectDepths = [
  ["depth-128", "cd6a46e0468dd9f5b0b57c88e4ab95989e8ad1228cdf29360bb77013cdebd2ed"],
  ["depth-129", null],
  ["maximum-container-depth-array", "abeefad8fca02bfde6a6ad9176acf0c6aa71378d23fc35c5305a58fc6ca84b20"],
  ["over-maximum-container-depth-array", null],
];

export const PACKAGE_ANSWERS = Object.freeze([
  ...PACKAGE_LIMITS.filter(limit => limit.side !== "reply").map(({ producer, caseId }) => {
    const limits = PACKAGE_LIMITS.filter(item => item.producer === producer && item.caseId === caseId);
    return refusal(producer, caseId, "invalid", limits.map(item => item.reason).join(" "));
  }),
  refusal(seller, "profile.local/missing-profile", "invalid",
    "Seller CLI line 582 requires an object when the profile is present, including null.", "seller_config_invalid"),
  refusal(seller, "profile.local/newer-module", "conflict",
    "Seller CLI lines 482, 563 and 587 require local document versions to match the compiled tuple.", "profile_versions_mismatch"),
  refusal(seller, "profile.local/unknown-revision", "conflict",
    "Seller CLI lines 480, 565 and 585 require the local revision to match the compiled revision.", "profile_revision_mismatch"),
  ...[seller, client].flatMap(producer => objectDepths.map(([name, canonicalSha256]) => ({
    producer, caseId: "bytes.raw/" + name, objectBody: true,
    reason: "The HTTP body must be an object. Replacing the outer array with an object preserves depth.",
    outcome: canonicalSha256 ? "accepted" : "refused", cause: canonicalSha256 ? null : "invalid", canonicalSha256,
  }))),
].map(row => Object.freeze({ ...row, rule: row.caseId.split("/")[0] })));
