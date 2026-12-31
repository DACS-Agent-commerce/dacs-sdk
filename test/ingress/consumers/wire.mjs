import assert from "node:assert/strict";
import { example } from "../cases/v2/stand-in.mjs";
import { accepted, answer, encode, hash, raw, refused, signingRecord } from "./answers.mjs";

const checked = (result, onSuccess = () => accepted()) =>
  result.ok ? onSuccess(result.value) : refused(result.error.cause);

function byteAnswer(sdk, { rule, input }) {
  const bytes = raw(input);
  if (rule === "bytes.hash" || input.options || input.nonBytesKind) {
    const options = rule === "bytes.hash" ? { expectedHash: input.expectedHash } : input.options;
    return checked(sdk.capture(bytes, options), value => accepted(value.canonicalHash));
  }
  try {
    const value = sdk.admitWireJson(bytes, sdk.MAX_INPUT_BYTES, "bad_json");
    return accepted(hash(sdk.canonicalize(value)));
  } catch (error) {
    if (!(error instanceof sdk.WireError)) throw error;
    // An ordinary order keeps the reader's own error; the Phase 1 revision keeps the shared refusal made from it.
    const { cause } = error;
    return refused(cause instanceof sdk.RawJsonAdmissionError ? sdk.refusal(cause.code).error.cause : cause.cause);
  }
}

function valueAnswer(sdk, { rule, input: i }) {
  if (rule === "account.spelling") return answer({ valid: sdk.isAccount(i.account) });
  if (rule === "address.logical") {
    return checked(sdk.checkAddress(i.address, () => {
      if (i.kind === "commit") return sdk.finalityCommitmentAddress(i.jobId);
      if (i.kind === "listing") return sdk.listingAddress(i.seller, i.listingId, i.version);
      return sdk.paymentEvidenceAddress(i.jobId, i.railId, i.phaseIndex);
    }));
  }
  if (rule === "amount.read") return checked(sdk.checkAmount(i.amount));
  if (rule === "amount.write" || rule === "amount.units") {
    try {
      return rule === "amount.units"
        ? answer({ units: sdk.baseUnits(i.amount, i.decimals) })
        : answer({ canonical: sdk.canonicalizeDecimal(i.amount) });
    } catch (error) {
      if (!(error instanceof sdk.DacsError)) throw error;
      return refused(sdk.refusal(error.code).error.cause);
    }
  }
  if (rule === "job.id") {
    if (!("left" in i)) return checked(sdk.checkJobId(i.jobId));
    return checked(sdk.checkJobId(i.left), () => checked(sdk.checkJobId(i.right)));
  }
  assert.ok(rule.startsWith("claim."));
  if ("left" in i) {
    return checked(sdk.checkClaim(i.left), () => checked(sdk.checkClaim(i.right),
      () => answer({ sameIdentity: sdk.sameCanonicalClaimIdentity(i.left, i.right) })));
  }
  return checked(sdk.checkClaim(i.claim), claim => {
    if (rule === "claim.canonical") return accepted();
    const { schemeStatus } = sdk.parseCanonicalClaimReference(claim);
    if (rule === "claim.unknown") return answer({ schemeStatus });
    return answer({ schemeStatus, aliasesDemosAgentDid: sdk.sameCanonicalClaimIdentity(claim, "did:demos:agent:" + claim.slice(-64)) });
  });
}

export function signingAnswer(sdk, { rule, input: i }) {
  if (rule === "sign.value") {
    const { signature: value, algorithm } = i;
    const listing = example("bytes.listing-size/exactly-16384").input.listing;
    const signature = { ...listing.signature, algorithm, value };
    if (!sdk.isComponentSignatureAlgorithm(algorithm) || !sdk.isCanonicalBase64Url(value) ||
        sdk.listingEnvelopeRefusal({ ...listing, signature }) !== null) return refused("invalid");
    if (algorithm === "ed25519" && !/^[0-9a-fA-F]{128}$/.test(value)) {
      try {
        sdk.envelopeSignatureBytes(value);
      } catch (error) {
        if (!(error instanceof sdk.WireError)) throw error;
        return refused("invalid");
      }
    }
    return answer({ charLength: value.length, byteLength: Buffer.from(value, "base64url").length });
  }
  const record = signingRecord(i);
  const cap = sdk.capture(encode(record));
  assert.ok(cap.ok);
  const result = i.fixture ? sdk.signingBytes(cap.value, "dacs-listing:v1:", "Listing")
    : sdk.signingBytes(cap.value, i.domain, i.recordType);
  return checked(result, value => accepted(hash(value.bytes)));
}

function profileAnswer(sdk, { rule, input: i }) {
  const gate = sdk.profileGate;
  if (rule === "profile.act") {
    const job = example("profile.job/" + (i.sessionScope === "finish-paid" ? "paid-finish-paid" : "not-known-read-back"));
    const session = verify(sdk, { ...job.input, role: i.role ?? "buyer" });
    assert.ok(session.ok);
    assert.equal(session.value.scope, i.sessionScope);
    const result = i.call === "enable" ? gate.enable(session.value) : gate.allow(session.value, i.act);
    return checked(result, () => answer({ allowed: result.ok }));
  }
  const result = verify(sdk, { ...i, role: rule === "profile.local" ? "buyer" : i.role });
  return checked(i.call === "enable" && result.ok ? gate.enable(result.value) : result,
    session => answer({ scope: session.scope }));
}

function verify(sdk, i) {
  const { role, jobId, buyer, seller, local, jobSaved, payment, admission } = i;
  let saved = i.saved;
  if (saved) {
    const bytes = saved.bytes?.rawUtf8Text !== undefined ? encode(saved.bytes) : encode({ payload: saved });
    saved = { bytes, hash: saved.hash ?? hash(bytes), policyDigest: saved.policyDigest };
  }
  let peer;
  if ("peer" in i) {
    const cap = sdk.capture(encode(i.peer));
    assert.ok(cap.ok);
    peer = cap.value;
  }
  return sdk.profileGate.verify({ role, jobId, buyer, seller, local, jobSaved, payment, admission, saved, peer });
}

export async function wireReader(load, extension) {
  const paths = [
    "ingress/v1/index", "ingress/v1/bytes/values", "wire/validate", "canonical/rawJson", "canonical/jcs",
    "canonical/hash", "canonical/addressing", "canonical/decimal", "negotiate/commitment", "identity/claimReference",
    "artifacts/signaturePredicates", "artifacts/validators", "errors",
  ];
  const sdk = {};
  for (const path of paths) {
    Object.assign(sdk, await load(path + extension));
  }
  return ex => {
    if (ex.rule === "bytes.listing-size") {
      const { listing } = ex.input;
      return sdk.listingEnvelopeRefusal(listing) === null ? accepted(sdk.contentHash(listing)) : refused("invalid");
    }
    if (ex.rule.startsWith("bytes.")) return byteAnswer(sdk, ex);
    if (ex.rule.startsWith("sign.")) return signingAnswer(sdk, ex);
    if (ex.rule.startsWith("profile.")) return profileAnswer(sdk, ex);
    return valueAnswer(sdk, ex);
  };
}
