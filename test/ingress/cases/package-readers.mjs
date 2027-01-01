import { PACKAGE_ANSWERS } from "./package-limits.mjs";

const peers = ["sdk-client", "sdk-seller"];
const seller = ["sdk-seller"];

function withoutReader(producers, rule, reason, names) {
  return producers.flatMap(producer => names.map(name => Object.freeze({
    producer, rule, caseId: rule + "/" + name, reason, outcome: "not asked", cause: null, canonicalSha256: null,
  })));
}

export const PACKAGE_CASES = Object.freeze([
  ...PACKAGE_ANSWERS,
  ...withoutReader(["sdk-node", ...peers], "bytes.hash", "The HTTP readers take no expected body hash.", [
    "changed-malformed-json", "changed-valid-json", "matches-recorded",
  ]),
  ...withoutReader(["sdk-node", "sdk-client"], "bytes.raw", "HTTP delivers bytes and cannot deliver a JavaScript value to the JSON reader.", [
    "not-uint8array-borrowed-proto", "not-uint8array-proxy", "not-uint8array-string", "not-uint8array-uint16",
  ]),
  ...withoutReader(peers, "amount.units", "The DEM converter fixes the scale at nine decimals.", ["bad-decimals"]),
  ...withoutReader(peers, "claim.demos-agent", "The claim reader returns an address or identity, without scheme status.", [
    "demos-address-not-alias",
  ]),
  ...withoutReader(peers, "claim.unknown", "The package exposes no scheme status for an unknown claim.", ["verbatim-text"]),
  ...withoutReader(seller, "profile.parties", "The doctor checks profiles without taking a buyer and seller pair.", ["same-buyer-seller"]),
  ...withoutReader(seller, "profile.job", "The seller passes saved job facts to an injected gate. It has no reader for job scope.", [
    "admission-invalid-admitted-at", "admission-of-other-party", "admission-of-other-session", "admission-other-version",
    "admission-own-role", "candidate-not-enabled", "expectation-without-admitted-at", "job-saved-false-with-saved",
    "job-saved-undefined-with-saved", "new-unpaid-admit", "no-admission-record", "not-known-read-back", "paid-finish-paid",
    "paid-or-unknown-held", "payment-other-job-proof", "payment-other-job-started", "payment-other-job-started-with-proof",
    "proof-short-hash-63", "proof-without-start", "seller-new-unpaid-admit", "unpaid-contradictory-saved",
    "unpaid-missing-saved", "unpaid-policy-changed", "unpaid-saved-hash-mismatch",
  ]),
  ...withoutReader(seller, "profile.act", "The seller delegates permission for a session action to the profile gate.", [
    "disallowed-act", "enable-on-paid", "paid-buyer-sign-request", "paid-seller-claim-receipt", "read-back-seller-read-back",
  ]),
  ...withoutReader(peers, "sign.cross-domain", "The listing message builder fixes the signing domain.", ["listing-under-composite"]),
  ...withoutReader(peers, "sign.hash-tag", "The package exposes no reader for these record hash tags.", ["sealed-bid", "session-reference-sb3"]),
  ...withoutReader(peers, "sign.pair", "The package has no signing message builder that takes these supplied records.", [
    "bundle-presentation", "composite", "evidence", "finality-commitment", "negative-zero-identity-bundle",
    "payee-bound-agreement", "proto-member-kept", "rail", "recipe", "revocation", "unknown-member-kept", "verifyresult",
  ]),
  ...withoutReader(peers, "sign.unknown-pair", "The package exposes no lookup by record type and signing domain.", [
    "constructor-record-type", "custom-label-rejected", "empty-label", "http-request-label", "missing-trailing-colon",
    "other-record-custom-label", "proto-record-type", "session-begin-label", "table-row", "wrong-record-case",
  ]),
  ...withoutReader(peers, "sign.value", "The signature reader takes Ed25519 values only.", [
    "ecdsa-secp256k1-value-96", "ecdsa-secp256k1-value-over-96", "sr1-aggregate-long-value",
  ]),
]);

const byPackage = new Map(PACKAGE_CASES.map(row => [row.producer + "/" + row.caseId, row]));
if (byPackage.size !== PACKAGE_CASES.length) throw new Error("duplicate package case");

export function packageCase(producer, caseId) {
  return byPackage.get(producer + "/" + caseId);
}
