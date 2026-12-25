import { generateKeyPairSync, sign as nodeSign } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  aggregatePresenceAwareCompositeVerification,
  presenceRequirementPreflight,
  type CompositeBundleRequirement,
} from "../../../../src/agent/compositeVerification.js";
// @ts-expect-error directory.mjs is a plain Node ESM module without a separate declaration file
import { createDirectoryClient } from "../../../../packages/dacs-client/src/dacs/directory.mjs";
import {
  acceptedChallenge,
  decideAnswer,
  decideAsk,
  decideCheck,
  type ChallengeHistory,
  type SavedChallenge,
} from "../../../../src/agent/presentationChallenge.js";
import {
  isCanonicalBase64Url,
  isComponentSignatureAlgorithm,
} from "../../../../src/artifacts/signaturePredicates.js";
import { listingEnvelopeRefusal } from "../../../../src/artifacts/validators.js";
import type { VerificationDecision } from "../../../../src/artifacts/types.js";
import {
  listingAddress,
  paymentEvidenceAddress,
} from "../../../../src/canonical/addressing.js";
import { baseUnits, canonicalizeDecimal } from "../../../../src/canonical/decimal.js";
import { contentHash, sha256Hex } from "../../../../src/canonical/hash.js";
import { canonicalize } from "../../../../src/canonical/jcs.js";
import { ageLimits, DEFAULT_AGES, readAgeSetting } from "../../../../src/credentials/ages.js";
import { leiCredential } from "../../../../src/credentials/lei.js";
import {
  readCredentials,
  type CredentialReadDeps,
} from "../../../../src/credentials/read.js";
import {
  IN_CODE_RECIPES,
  inCodeDomainRecipe,
  type DomainRecipe,
} from "../../../../src/credentials/recipes.js";
import {
  describeRequirement,
  requirementFor,
  type CheckableNow,
  type CredentialChoice,
} from "../../../../src/credentials/requirement.js";
import { credentialAt, usablePass } from "../../../../src/credentials/saved.js";
import type {
  CheckedCredential,
  ClaimedCredential,
  SavedPass,
} from "../../../../src/credentials/types.js";
import { ed25519Verify, publicKeyFromRaw, rawPublicKey } from "../../../../src/crypto/ed25519Verify.js";
import type {
  DemosGcrDomainMetadata,
  DemosGcrResolution,
} from "../../../../src/identity/domainClaimVerification.js";
import { signedBytes } from "../../../../src/crypto/signedBytes.js";
import {
  autoAcceptInstanceBytes,
  sessionBindingBytes,
} from "../../../../src/crypto/signing.js";
import { DacsError } from "../../../../src/errors.js";
import {
  parseCanonicalClaimReference,
  sameCanonicalClaimIdentity,
} from "../../../../src/identity/claimReference.js";
import { identityBundleHash } from "../../../../src/identity/bundle.js";
import type { Evaluation } from "../../../../src/identity/presentationContract.js";
import { checkPresentation } from "../../../../src/identity/presentationControl.js";
import { capture, type Captured } from "../../../../src/ingress/v1/bytes/capture.js";
import {
  checkAddress,
  checkAmount,
  checkClaim,
  checkJobId,
  isAccount,
} from "../../../../src/ingress/v1/bytes/values.js";
import { onePolicy, policyIn, type Policy } from "../../../../src/ingress/v1/contract/compatibility.js";
import { readProblem } from "../../../../src/ingress/v1/contract/refusals.js";
import type { Result } from "../../../../src/ingress/v1/contract/types.js";
import type { AdmissionRecord, VersionPin } from "../../../../src/ingress/v1/profile/admission.js";
import {
  profileGate,
  type JobAct,
  type JobRole,
  type PaymentRecords,
  type ProfileGateInput,
  type SavedRequest,
  type Session,
} from "../../../../src/ingress/v1/profile/gate.js";
import {
  admitParticipant,
  expectParticipant,
  stillAdmitted,
  type OwnList,
  type SessionAsk,
} from "../../../../src/ingress/v1/profile/ownList.js";
import { PHASE1_POLICY, type Profile } from "../../../../src/ingress/v1/profile/policy.js";
import { signingBytes } from "../../../../src/ingress/v1/signing/signing-bytes.js";
import { finalityCommitmentAddress } from "../../../../src/negotiate/commitment.js";
import type { BundleRequirement, IdentityBundle } from "../../../../src/artifacts/types.js";

// @ts-expect-error stand-in.mjs is a plain Node ESM test helper without a separate declaration file
import * as rawStandIn from "./stand-in.mjs";

interface PublicActor {
  readonly role: string;
  readonly claim: string;
  readonly publicKeyHex: string;
}

interface SharedExample {
  readonly id: string;
  readonly rule: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly expected: "accepted" | "refused";
  readonly word: string | null;
  readonly wordOpen?: true;
  readonly wordList?: string;
  readonly cause?: string;
  readonly next?: string;
  readonly want?: Readonly<Record<string, unknown>>;
  readonly note?: string;
}

interface StandInModule {
  actors(): Readonly<Record<string, PublicActor>>;
  examples(): readonly SharedExample[];
}

const standIn = rawStandIn as StandInModule;
const allExamples = standIn.examples();
const allActors = standIn.actors();

const enc = (value: unknown): Uint8Array =>
  new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value));
const hexOf = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const keyOfClaim = (claim: string) => publicKeyFromRaw(Buffer.from(claim.slice(-64), "hex"));
const rawBytesOf = (input: Readonly<Record<string, unknown>>): Uint8Array => {
  if (typeof input.rawHex === "string") return Buffer.from(input.rawHex, "hex");
  if (typeof input.rawUtf8Text === "string") return new TextEncoder().encode(input.rawUtf8Text);
  throw new Error("row has neither rawHex nor rawUtf8Text");
};

const NON_RUN_REASONS: Readonly<Record<string, string>> = {
  "prompt.approval/valid": "no program: C02.browser is not on this line",
  "prompt.approval/unreadable": "no program: C02.browser is not on this line",
  "prompt.approval/wrong-form": "no program: C02.browser is not on this line",
  "prompt.approval/wrong-origin": "no program: C02.browser is not on this line",
  "prompt.approval/wrong-wallet": "no program: C02.browser is not on this line",
  "prompt.approval/wrong-network": "no program: C02.browser is not on this line",
  "prompt.approval/expired-or-skewed-time": "no program: C02.browser is not on this line",
  "prompt.approval/listing-mismatch": "no program: C02.browser is not on this line",
  "prompt.approval/terms-mismatch": "no program: C02.browser is not on this line",
  "prompt.approval/profile-mismatch": "no program: C02.browser is not on this line",
  "prompt.approval/listing-signature-invalid": "no program: C02.browser is not on this line",
  "credential.requirement/asked-and-too-old": "no program emits fault counterparty on stale maxAge without a signed CompositeVerificationRecord (CRED.require); verifyCompositeVerificationRecord only turns mixedEntries effectiveDecision to fail",
};

const KNOWN_DIFFERENCES: Readonly<Record<string, string>> = {
  "claim.canonical/colon-in-parameter": "Phase-1-off read-repair (C02.bytes.md:299-303): checkClaim refuses non-canonical input; set expects accepted",
  "claim.canonical/parameters-sorted": "Phase-1-off read-repair (C02.bytes.md:299-303): checkClaim refuses non-canonical input; set expects accepted",
  "claim.canonical/scheme-case-on-read": "Phase-1-off read-repair (C02.bytes.md:299-303): checkClaim refuses non-canonical input; set expects accepted",
  "claim.demos-agent/scheme-case-on-read": "Phase-1-off read-repair (C02.bytes.md:299-303): checkClaim refuses non-canonical input; set expects accepted",
  "sign.hash-tag/signature-separator": "OFF_IN_PHASE_1: signingBytes refuses with SIGNING-PAIR-NOT-LISTED; Standard accepts",
  "sign.pair/agreement": "OFF_IN_PHASE_1: signingBytes refuses with SIGNING-PAIR-NOT-LISTED; Standard accepts",
  "sign.pair/amendment": "OFF_IN_PHASE_1: signingBytes refuses with SIGNING-PAIR-NOT-LISTED; Standard accepts",
  "sign.pair/auto-accept-commitment": "OFF_IN_PHASE_1: signingBytes refuses with SIGNING-PAIR-NOT-LISTED; Standard accepts",
  "sign.pair/bundle": "OFF_IN_PHASE_1: signingBytes refuses with SIGNING-PAIR-NOT-LISTED; Standard accepts",
  "sign.pair/bundle-binding": "OFF_IN_PHASE_1: signingBytes refuses with SIGNING-PAIR-NOT-LISTED; Standard accepts",
  "sign.pair/channelmsg": "OFF_IN_PHASE_1: signingBytes refuses with SIGNING-PAIR-NOT-LISTED; Standard accepts",
  "sign.pair/commitment": "OFF_IN_PHASE_1: signingBytes refuses with SIGNING-PAIR-NOT-LISTED; Standard accepts",
  "sign.pair/entitlement": "OFF_IN_PHASE_1: signingBytes refuses with SIGNING-PAIR-NOT-LISTED; Standard accepts",
  "sign.pair/evidence-bound-fault-bundle": "OFF_IN_PHASE_1: signingBytes refuses with SIGNING-PAIR-NOT-LISTED; Standard accepts",
  "sign.pair/evidence-bound-fault-bundle-pointer": "OFF_IN_PHASE_1: signingBytes refuses with SIGNING-PAIR-NOT-LISTED; Standard accepts",
  "sign.pair/fault-bundle": "OFF_IN_PHASE_1: signingBytes refuses with SIGNING-PAIR-NOT-LISTED; Standard accepts",
  "sign.pair/fault-bundle-pointer": "OFF_IN_PHASE_1: signingBytes refuses with SIGNING-PAIR-NOT-LISTED; Standard accepts",
  "sign.pair/identity-bound-agreement": "OFF_IN_PHASE_1: signingBytes refuses with SIGNING-PAIR-NOT-LISTED; Standard accepts",
  "sign.pair/identity-bound-payee-agreement": "OFF_IN_PHASE_1: signingBytes refuses with SIGNING-PAIR-NOT-LISTED; Standard accepts",
  "sign.pair/payload-attestation": "OFF_IN_PHASE_1: signingBytes refuses with SIGNING-PAIR-NOT-LISTED; Standard accepts",
  "sign.pair/prior-payment-disposition": "OFF_IN_PHASE_1: signingBytes refuses with SIGNING-PAIR-NOT-LISTED; Standard accepts",
  "sign.pair/rating": "OFF_IN_PHASE_1: signingBytes refuses with SIGNING-PAIR-NOT-LISTED; Standard accepts",
  "sign.pair/transcript": "OFF_IN_PHASE_1: signingBytes refuses with SIGNING-PAIR-NOT-LISTED; Standard accepts",
  "sign.two-part/auto-accept-instance": "OFF_IN_PHASE_1: signingBytes refuses with SIGNING-PAIR-NOT-LISTED; Standard accepts (autoAcceptInstanceBytes matches)",
  "sign.two-part/session-binding": "OFF_IN_PHASE_1: signingBytes refuses with SIGNING-PAIR-NOT-LISTED; Standard accepts (sessionBindingBytes matches)",
};

const CANDIDATE_PROFILE: Profile = {
  ...PHASE1_POLICY.active,
  chainIdentity: "d59b54c2f70305e03d3a7e4d469f38295ffe4e4a62cb59b9f887057d0e5ca4bc",
  pinVersion: "dacs-demos-testnet-identity/2026-10-21",
};
const JOB_ID = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const BUYER = allActors["actor-revised-buyer"]!.claim;
const SELLER = allActors["actor-revised-seller"]!.claim;
const DIGEST = "f5bff1c0814027005c0e38ba48546272aa56b2bcd8fedf80ad7f1722bcb9e366";
const PAID: PaymentRecords = { started: { jobId: JOB_ID }, proof: { jobId: JOB_ID, txHash: "b".repeat(64) } };
const UNPAID: PaymentRecords = { started: null, proof: null };
const UNKNOWN_PAY: PaymentRecords = { started: { jobId: JOB_ID }, proof: null };

function expectResultMatch(ex: SharedExample, res: Result<unknown>): void {
  if (ex.expected === "accepted") {
    expect(res.ok, `${ex.id}: expected accepted, got ${res.ok ? "ok" : res.error.code}`).toBe(true);
    return;
  }
  expect(res.ok, `${ex.id}: expected refused (${ex.word ?? "open"}), got accepted`).toBe(false);
  if (!res.ok && !ex.wordOpen) {
    if (ex.word !== null) expect(res.error.code, `${ex.id} code`).toBe(ex.word);
    if (ex.cause !== undefined) expect(res.error.cause, `${ex.id} cause`).toBe(ex.cause);
    if (ex.next !== undefined) expect(res.error.next, `${ex.id} next`).toBe(ex.next);
  }
}

function makeCaptured(payload: unknown): Captured {
  const res = capture(enc({ payload }));
  if (!res.ok) throw new Error(`capture failed: ${res.error.code}`);
  return res.value;
}

function savedFrom(profile: Profile, extra: Record<string, unknown> = {}): SavedRequest {
  const bytes = enc(canonicalize({ payload: { jobId: JOB_ID, buyer: BUYER, seller: SELLER, profile, ...extra } }));
  return { bytes, hash: sha256Hex(bytes), policyDigest: DIGEST };
}

function makeAdmission(role: JobRole, profile: Profile): AdmissionRecord {
  return {
    jobId: JOB_ID,
    role: role === "buyer" ? "seller" : "buyer",
    party: role === "buyer" ? SELLER : BUYER,
    pin: { base: profile.base, revision: profile.revision, modules: profile.modules },
    admittedAt: 1790000000000,
  };
}

function nonBytesValue(kind: string, value: unknown): unknown {
  if (kind === "string") return value;
  if (kind === "uint16array") return new Uint16Array([123, 125]);
  if (kind === "proxy-uint8array") return new Proxy(new Uint8Array([123, 125]), {});
  if (kind === "borrowed-prototype") {
    const obj = Object.create(Uint8Array.prototype) as Uint8Array;
    return obj;
  }
  throw new Error(`unknown nonBytesKind: ${kind}`);
}

function runBytesRaw(ex: SharedExample): void {
  const inp = ex.input;
  const raw = typeof inp.nonBytesKind === "string"
    ? (nonBytesValue(inp.nonBytesKind, inp.value) as Uint8Array)
    : rawBytesOf(inp);
  const res = capture(raw, inp.options as { maxBytes?: number; expectedHash?: string } | undefined);
  expectResultMatch(ex, res);
  if (res.ok && ex.want) {
    if (typeof ex.want.rawByteLength === "number") expect(res.value.size, ex.id).toBe(ex.want.rawByteLength);
    if (typeof ex.want.canonicalSha256 === "string") expect(res.value.canonicalHash, ex.id).toBe(ex.want.canonicalSha256);
    if (typeof ex.want.canonicalUtf8Hex === "string") expect(hexOf(res.value.canonical()), ex.id).toBe(ex.want.canonicalUtf8Hex);
    if (typeof ex.want.unsignedListingBytes === "number") {
      const val = res.value.value as Record<string, unknown>;
      const unsigned = Object.fromEntries(Object.entries(val).filter(([k]) => k !== "signature"));
      expect(Buffer.byteLength(canonicalize(unsigned), "utf8"), ex.id).toBe(ex.want.unsignedListingBytes);
    }
  }
}

function runBytesHash(ex: SharedExample): void {
  const raw = rawBytesOf(ex.input);
  const res = capture(raw, { expectedHash: ex.input.expectedHash as string });
  expectResultMatch(ex, res);
  if (res.ok && ex.want) {
    if (typeof ex.want.canonicalSha256 === "string") expect(res.value.canonicalHash, ex.id).toBe(ex.want.canonicalSha256);
    if (typeof ex.want.canonicalUtf8Hex === "string") expect(hexOf(res.value.canonical()), ex.id).toBe(ex.want.canonicalUtf8Hex);
  }
}

function runListingSize(ex: SharedExample): void {
  const listing = ex.input.listing as Record<string, unknown>;
  const refusal = listingEnvelopeRefusal(listing);
  const accepted = refusal === null;
  expect(accepted, `${ex.id}: listingEnvelopeRefusal=${String(refusal)}`).toBe(ex.expected === "accepted");
  const unsigned = Object.fromEntries(Object.entries(listing).filter(([k]) => k !== "signature"));
  const unsignedBytes = Buffer.from(canonicalize(unsigned), "utf8");
  if (typeof ex.want?.unsignedByteLength === "number") {
    expect(unsignedBytes.length, ex.id).toBe(ex.want.unsignedByteLength);
  }
  if (ex.want?.signerLength !== undefined) {
    expect((listing.signature as { signer: string }).signer.length, ex.id).toBe(ex.want.signerLength);
  }
  if (typeof ex.want?.canonicalSha256 === "string") {
    expect(contentHash(listing), ex.id).toBe(ex.want.canonicalSha256);
  }
  if (typeof ex.want?.signedBytesHex === "string") {
    expect(hexOf(signedBytes("dacs-listing:v1:", contentHash(listing))), ex.id).toBe(ex.want.signedBytesHex);
  }
}

function runAccountSpelling(ex: SharedExample): void {
  const valid = isAccount(ex.input.account);
  expect(valid, ex.id).toBe(ex.want?.valid);
}

function runAddressLogical(ex: SharedExample): void {
  const inp = ex.input;
  const res = checkAddress(inp.address, () => {
    if (inp.kind === "commit") return finalityCommitmentAddress(inp.jobId as string);
    if (inp.kind === "listing") return listingAddress(inp.seller as string, inp.listingId as string, inp.version as number);
    if (inp.kind === "payment") return paymentEvidenceAddress(inp.jobId as string, inp.railId as string, inp.phaseIndex as number);
    throw new Error(`unknown address kind: ${String(inp.kind)}`);
  });
  expectResultMatch(ex, res);
}

function runJobId(ex: SharedExample): void {
  const inp = ex.input;
  if ("left" in inp && "right" in inp) {
    const left = checkJobId(inp.left);
    const right = checkJobId(inp.right);
    expectResultMatch(ex, left.ok ? right : left);
    return;
  }
  expectResultMatch(ex, checkJobId(inp.jobId));
}

function runClaimRule(ex: SharedExample): void {
  const inp = ex.input;
  if ("left" in inp && "right" in inp) {
    const left = checkClaim(inp.left);
    const right = checkClaim(inp.right);
    expectResultMatch(ex, left.ok ? right : left);
    if (typeof ex.want?.sameIdentity === "boolean") {
      expect(sameCanonicalClaimIdentity(inp.left, inp.right), ex.id).toBe(ex.want.sameIdentity);
    }
    return;
  }
  const res = checkClaim(inp.claim);
  expectResultMatch(ex, res);
  if (ex.want) {
    const parsed = parseCanonicalClaimReference(inp.claim);
    if (typeof ex.want.schemeStatus === "string") {
      expect(parsed?.schemeStatus, ex.id).toBe(ex.want.schemeStatus);
    }
    if (ex.want.aliasesDemosAgentDid === false) {
      const hex = typeof inp.claim === "string" ? inp.claim.slice(-64) : "";
      expect(sameCanonicalClaimIdentity(inp.claim, `did:demos:agent:${hex}`), ex.id).toBe(false);
    }
  }
}

function runAmountRead(ex: SharedExample): void {
  expectResultMatch(ex, checkAmount(ex.input.amount));
}

function runAmountWrite(ex: SharedExample): void {
  try {
    const canonical = canonicalizeDecimal(ex.input.amount as string);
    expect(ex.expected, `${ex.id}: got ${canonical}`).toBe("accepted");
    if (typeof ex.want?.canonical === "string") expect(canonical, ex.id).toBe(ex.want.canonical);
  } catch (err) {
    expect(ex.expected, `${ex.id}: threw ${String(err)}`).toBe("refused");
    if (err instanceof DacsError && ex.word !== null) expect(err.code, ex.id).toBe(ex.word);
  }
}

function runAmountUnits(ex: SharedExample): void {
  try {
    const units = baseUnits(ex.input.amount as string, ex.input.decimals as number);
    expect(ex.expected, `${ex.id}: got ${units}`).toBe("accepted");
    if (typeof ex.want?.units === "string") expect(units, ex.id).toBe(ex.want.units);
  } catch (err) {
    expect(ex.expected, `${ex.id}: threw ${String(err)}`).toBe("refused");
    if (err instanceof DacsError && ex.word !== null) expect(err.code, ex.id).toBe(ex.word);
  }
}

function runContractRefusal(ex: SharedExample): void {
  expectResultMatch(ex, readProblem(ex.input.problem));
}

function runContractPolicy(ex: SharedExample): void {
  const found = ex.input.found as readonly Policy[];
  const approved = ex.input.approved as readonly string[];
  const one = onePolicy(found);
  const res = one.ok ? policyIn(approved, one.value) : one;
  expectResultMatch(ex, res);
  if (res.ok && typeof ex.want?.digest === "string") expect(res.value.digest, ex.id).toBe(ex.want.digest);
}

function runAdmissionRecord(ex: SharedExample): void {
  const inp = ex.input;
  let res: Result<unknown>;
  if (inp.call === "stillAdmitted") {
    res = stillAdmitted(inp.record as AdmissionRecord, inp.list as OwnList, inp.ownPin as VersionPin, inp.session as SessionAsk);
  } else if (inp.call === "admitParticipant") {
    const proven = inp.proven as SessionAsk;
    res = admitParticipant(
      inp.expected as AdmissionRecord,
      { ...proven, party: (inp.alternateSpelling as string | undefined) ?? proven.party },
      1790000000000,
    );
  } else if (inp.provenParty !== undefined) {
    const expected = expectParticipant(inp.list as OwnList, inp.ownPin as VersionPin, {
      jobId: inp.jobId as string,
      role: inp.role as "buyer" | "seller",
      party: inp.provenParty as string,
    });
    res = expected.ok
      ? admitParticipant(expected.value, { jobId: inp.jobId as string, role: inp.role as "buyer" | "seller", party: inp.provenParty as string }, inp.now as number)
      : expected;
  } else {
    res = expectParticipant(
      inp.listReadable === false ? undefined : (inp.list as OwnList),
      inp.ownPin as VersionPin,
      { jobId: inp.jobId as string, role: inp.role as "buyer" | "seller", party: inp.party as string },
    );
  }
  expectResultMatch(ex, res);
  if (res.ok && ex.want?.record !== undefined) expect(res.value, ex.id).toStrictEqual(ex.want.record);
}

function runProfileRule(ex: SharedExample): void {
  const inp = ex.input;
  if (ex.rule === "profile.act") {
    const s = profileGate.verify({
      role: (inp.role as JobRole | undefined) ?? "buyer",
      jobId: JOB_ID,
      buyer: BUYER,
      seller: SELLER,
      local: { profile: CANDIDATE_PROFILE, policyDigest: DIGEST },
      jobSaved: true,
      saved: savedFrom(CANDIDATE_PROFILE),
      payment: inp.sessionScope === "finish-paid" ? PAID : UNKNOWN_PAY,
      admission: undefined,
    });
    if (!s.ok) throw new Error(`${ex.id}: setup verify failed with ${s.error.code}`);
    const res = inp.call === "enable" ? profileGate.enable(s.value) : profileGate.allow(s.value, inp.act as JobAct);
    expectResultMatch(ex, res);
    if (ex.want?.allowed === true) expect(res.ok, ex.id).toBe(true);
    return;
  }
  const wrapRaw = (raw: unknown): Captured => {
    if (raw && typeof raw === "object" && "rawUtf8Text" in raw && typeof raw.rawUtf8Text === "string") {
      const cap = capture(enc(raw.rawUtf8Text));
      if (!cap.ok) throw new Error(`capture failed: ${cap.error.code}`);
      return cap.value;
    }
    const cap = capture(enc(raw));
    if (!cap.ok) throw new Error(`capture failed: ${cap.error.code}`);
    return cap.value;
  };
  const wrapSaved = (raw: unknown): SavedRequest | null | undefined => {
    if (raw === null || raw === undefined) return raw;
    const rec = raw as Record<string, unknown>;
    const rawBytes = rec.bytes;
    const bytes = rawBytes && typeof rawBytes === "object" && "rawUtf8Text" in rawBytes && typeof rawBytes.rawUtf8Text === "string"
      ? enc(rawBytes.rawUtf8Text)
      : enc({ payload: rec });
    return {
      bytes,
      hash: typeof rec.hash === "string" ? rec.hash : sha256Hex(bytes),
      policyDigest: String(rec.policyDigest),
    };
  };
  const localObj = inp.local as { profile: Profile; policyDigest: unknown };
  const localProf = localObj.profile ?? CANDIDATE_PROFILE;
  const peerObj = inp.peer && typeof inp.peer === "object" ? (inp.peer as Record<string, unknown>) : undefined;
  const savedObj = inp.saved && typeof inp.saved === "object" ? (inp.saved as Record<string, unknown>) : undefined;
  const peerSource = peerObj && "rawUtf8Text" in peerObj ? (JSON.parse(peerObj.rawUtf8Text as string) as Record<string, unknown>) : peerObj;
  const admObj = inp.admission && typeof inp.admission === "object" ? (inp.admission as Record<string, unknown>) : undefined;
  const role: JobRole = (inp.role as JobRole | undefined) ?? (admObj?.role === "buyer" ? "seller" : "buyer");
  const gateInput: ProfileGateInput = {
    role,
    jobId: (inp.jobId as string | undefined) ?? (peerSource?.jobId as string | undefined) ?? (savedObj?.jobId as string | undefined) ?? JOB_ID,
    buyer: (inp.buyer as string | undefined) ?? (peerSource?.buyer as string | undefined) ?? (savedObj?.buyer as string | undefined) ?? BUYER,
    seller: (inp.seller as string | undefined) ?? (peerSource?.seller as string | undefined) ?? (savedObj?.seller as string | undefined) ?? SELLER,
    local: localObj,
    jobSaved: "jobSaved" in inp ? (inp.jobSaved as boolean | undefined) : false,
    saved: "saved" in inp ? wrapSaved(inp.saved) : null,
    payment: "payment" in inp ? (inp.payment as PaymentRecords | undefined) : UNPAID,
    peer: "peer" in inp ? wrapRaw(inp.peer) : makeCaptured({ profile: localProf }),
    admission: "admission" in inp ? (inp.admission as AdmissionRecord | null | undefined) : makeAdmission(role, localProf),
  };
  const verified = profileGate.verify(gateInput);
  const res = inp.call === "enable" && verified.ok ? profileGate.enable(verified.value) : verified;
  expectResultMatch(ex, res);
  if (res.ok && ex.want?.scope) expect((res.value as Session).scope, ex.id).toBe(ex.want.scope);
}

function runSigningRule(ex: SharedExample): void {
  const inp = ex.input;
  if (ex.id === "sign.pair/recorded-listing-and-bundle") {
    const url = new URL(`../../../../packages/dacs-client/test/fixtures/${String(inp.fixture)}.json`, import.meta.url);
    const answer = JSON.parse(readFileSync(url, "utf8")) as { storageProgram: { data: Record<string, unknown> } };
    const listing = answer.storageProgram.data;
    const cap = capture(enc(listing));
    if (!cap.ok) throw new Error(`capture failed: ${cap.error.code}`);
    const res = signingBytes(cap.value, "dacs-listing:v1:", "Listing");
    expectResultMatch(ex, res);
    if (res.ok && ex.want) {
      expect(res.value.recordHash, ex.id).toBe(ex.want.recordHash);
      expect(hexOf(res.value.bytes), ex.id).toBe(ex.want.signedBytesHex);
    }
    return;
  }
  if (ex.rule === "sign.two-part") {
    const bytes = inp.recordType === "AutoAcceptInstance"
      ? autoAcceptInstanceBytes(inp.agreementHash as string, inp.autoAcceptCommitmentHash as string)
      : sessionBindingBytes(inp.sessionKeyHex as string, inp.bundleHash as string);
    if (typeof ex.want?.signedBytesHex === "string") expect(hexOf(bytes), ex.id).toBe(ex.want.signedBytesHex);
    if (typeof ex.want?.signature === "string" && typeof ex.want?.signer === "string") {
      expect(ed25519Verify(bytes, Buffer.from(ex.want.signature, "base64url"), keyOfClaim(ex.want.signer)), ex.id).toBe(true);
    }
    const cap = capture(enc({}));
    if (!cap.ok) throw new Error("capture failed");
    const res = signingBytes(cap.value, inp.domain as string, inp.recordType as string);
    expectResultMatch(ex, res);
    return;
  }
  const bytes = typeof inp.rawUtf8Text === "string"
    ? new TextEncoder().encode(inp.rawUtf8Text)
    : enc("value" in inp ? inp.value : inp.record);
  const cap = capture(bytes);
  if (!cap.ok) throw new Error(`${ex.id}: capture failed with ${cap.error.code}`);
  const res = signingBytes(cap.value, inp.domain as string, inp.recordType as string);
  expectResultMatch(ex, res);
  if (res.ok && ex.want) {
    if (typeof ex.want.recordHash === "string") expect(res.value.recordHash, ex.id).toBe(ex.want.recordHash);
    if (typeof ex.want.signedBytesHex === "string") expect(hexOf(res.value.bytes), ex.id).toBe(ex.want.signedBytesHex);
    if (typeof ex.want.signature === "string") {
      const sigBytes = Buffer.from(ex.want.signature, "base64url");
      const ok = Object.values(allActors).some((actor) => {
        try {
          return ed25519Verify(res.value.bytes, sigBytes, publicKeyFromRaw(Buffer.from(actor.publicKeyHex, "hex")));
        } catch {
          return false;
        }
      });
      expect(ok, `${ex.id}: signature verify`).toBe(true);
    }
  }
}

function runSignValue(ex: SharedExample): void {
  const sig = ex.input.signature as string;
  const alg = ex.input.algorithm as string;
  const base64Ok = isComponentSignatureAlgorithm(alg) && isCanonicalBase64Url(sig);
  const decoded = base64Ok ? Buffer.from(sig, "base64url") : null;
  const ed25519LenOk = alg !== "ed25519" || (decoded !== null && decoded.length === 64);
  const ecdsaLenOk = alg !== "ecdsa-secp256k1" || sig.length <= 96;
  const accepted = base64Ok && ed25519LenOk && ecdsaLenOk;
  expect(accepted, `${ex.id}: base64Ok=${String(base64Ok)} alg=${alg} charLen=${sig.length}`).toBe(ex.expected === "accepted");
  if (typeof ex.want?.charLength === "number") expect(sig.length, ex.id).toBe(ex.want.charLength);
  if (typeof ex.want?.byteLength === "number" && decoded !== null) expect(decoded.length, ex.id).toBe(ex.want.byteLength);
}

function runVetPresentation(ex: SharedExample): void {
  const inp = ex.input;
  if (typeof inp.rawUtf8Text === "string") {
    const cap = capture(new TextEncoder().encode(inp.rawUtf8Text));
    expectResultMatch(ex, cap);
    return;
  }
  const bundle = inp.bundle as IdentityBundle;
  const expectedNonce = inp.expectedNonce as string;
  const expectedParty = inp.expectedParty as string;
  const check = checkPresentation(bundle, { nonce: expectedNonce, for: { subject: expectedParty } });
  if (inp.requirement !== undefined) {
    expect(check.ok, `${ex.id}: presentation check`).toBe(true);
    const reqErr = presenceRequirementPreflight(inp.requirement as CompositeBundleRequirement);
    expect(reqErr === null, `${ex.id}: preflight=${String(reqErr)}`).toBe(ex.expected === "accepted");
    return;
  }
  const accepted = check.ok;
  if (ex.expected === "accepted") {
    expect(accepted, `${ex.id}: got ${check.ok ? "ok" : check.refusal}`).toBe(true);
    if (ex.want) {
      if (typeof ex.want.bundleHash === "string") expect(identityBundleHash(bundle), ex.id).toBe(ex.want.bundleHash);
      if (typeof ex.want.signedBytesHex === "string") {
        expect(hexOf(signedBytes("dacs-bundle-presentation:v1:", identityBundleHash(bundle))), ex.id).toBe(ex.want.signedBytesHex);
      }
    }
    return;
  }
  expect(accepted, `${ex.id}: expected refused (${ex.want?.checkRefusal ?? ex.word ?? "open"}), got accepted`).toBe(false);
  if (!check.ok && typeof ex.want?.checkRefusal === "string") {
    expect(check.refusal, `${ex.id} checkRefusal`).toBe(ex.want.checkRefusal);
  }
}

function makeEvaluation(jobId: string, evaluator: string, subject: string): Evaluation {
  const reqObj: BundleRequirement = {
    requirementVersion: "1",
    required: [{ scheme: "did", verificationRequired: false }],
    preferredPresentation: "any",
    primaryClaimSelector: "did",
  };
  return {
    session: { job: jobId, parties: { buyer: BUYER, seller: SELLER } },
    evaluator,
    subject,
    requirement: sha256Hex(canonicalize(reqObj)),
  };
}

function runChallengeNonce(ex: SharedExample): void {
  const inp = ex.input;
  const req = makeEvaluation(inp.jobId as string, SELLER, BUYER);
  const c1: SavedChallenge = { challenge: { for: req, nonce: "1".repeat(64), until: 1000 }, state: "issued", request: "r1", owner: null, why: null };
  const history: ChallengeHistory = { job: "unpaid", deadline: 5000, challenges: [c1] };
  const msgNonce = inp.messageNonce === null ? undefined : (inp.messageNonce as string);
  const decision = decideAnswer(history, { job: inp.jobId as string, sender: BUYER, nonce: msgNonce, owner: "o1" }, { now: 100, uncertainty: 0 });
  const accepted = decision.refusal === null;
  expect(accepted, `${ex.id}: refusal=${String(decision.refusal)}`).toBe(ex.expected === "accepted");
  if (ex.want) {
    if (ex.want.jobOpen === true) expect(decision.endsJob, ex.id).toBe(false);
    if (ex.want.acceptedPresentations === 0) expect(acceptedChallenge(history), ex.id).toBeNull();
  }
}

function runChallengeReplace(ex: SharedExample): void {
  const inp = ex.input;
  if (Array.isArray(inp.sequence)) {
    const req = makeEvaluation(inp.jobId as string, SELLER, BUYER);
    const c1: SavedChallenge = { challenge: { for: req, nonce: "1".repeat(64), until: 500 }, state: "issued", request: "r1", owner: null, why: null };
    const h0: ChallengeHistory = { job: "unpaid", deadline: 5000, challenges: [c1] };
    const ask = decideAsk(h0, { request: "r2", evaluation: req, nonce: "2".repeat(64), lifetime: 900 }, { now: 600, uncertainty: 0 });
    expect(ask.refusal, ex.id).toBeNull();
    const c2 = ask.save!;
    const h1: ChallengeHistory = { job: "unpaid", deadline: 5000, challenges: [c1, c2] };
    const a2 = decideAnswer(h1, { job: inp.jobId as string, sender: BUYER, nonce: c2.challenge.nonce, owner: "o2" }, { now: 700, uncertainty: 0 });
    expect(a2.refusal, ex.id).toBeNull();
    const h2: ChallengeHistory = { job: "unpaid", deadline: 5000, challenges: [c1, { ...c2, state: "attempted", owner: "o2" }] };
    const late = decideAnswer(h2, { job: inp.jobId as string, sender: BUYER, nonce: c1.challenge.nonce, owner: "o3" }, { now: 800, uncertainty: 0 });
    expect(late.refusal !== null, ex.id).toBe(true);
    expect(late.endsJob, ex.id).toBe(false);
    const fin = decideCheck(h2, { owner: "o2", outcome: "proved" });
    expect(fin.refusal, ex.id).toBeNull();
    const h3: ChallengeHistory = { job: "unpaid", deadline: 5000, challenges: [c1, { ...c2, state: "accepted", owner: null }] };
    expect(acceptedChallenge(h3)?.challenge.nonce, ex.id).toBe(c2.challenge.nonce);
    return;
  }
  const repState = inp.replacementState as string;
  const stateMap: Record<string, SavedChallenge["state"]> = {
    open: "issued",
    checked: "attempted",
    accepted: "accepted",
    expired: "failed",
  };
  const party = inp.direction === "buyer-to-seller" ? allActors["actor-buyer"]!.claim : allActors["actor-seller"]!.claim;
  const evaluator = inp.direction === "buyer-to-seller" ? allActors["actor-seller"]!.claim : allActors["actor-buyer"]!.claim;
  const ev = makeEvaluation(inp.jobId as string, evaluator, party);
  const c1: SavedChallenge = { challenge: { for: ev, nonce: "1".repeat(64), until: 500 }, state: "issued", request: "r1", owner: null, why: null };
  const c2: SavedChallenge = {
    challenge: { for: ev, nonce: "2".repeat(64), until: 1000 },
    state: stateMap[repState]!,
    request: "r2",
    owner: repState === "checked" ? "o2" : null,
    why: repState === "expired" ? "late" : null,
  };
  const history: ChallengeHistory = { job: "unpaid", deadline: 5000, challenges: [c1, c2] };
  const time = String(inp.responder) === party ? { now: 600, uncertainty: 0 } : { now: 200, uncertainty: 0 };
  const decision = decideAnswer(history, { job: inp.jobId as string, sender: inp.responder as string, nonce: c1.challenge.nonce, owner: "o3" }, time);
  expect(decision.refusal === null, `${ex.id}: refusal=${String(decision.refusal)}`).toBe(ex.expected === "accepted");
  expect(decision.endsJob, ex.id).toBe(false);
}

async function runDirectoryRow(ex: SharedExample): Promise<void> {
  const row = ex.input.row as Record<string, unknown>;
  const client = createDirectoryClient({
    origin: "https://directory.example",
    fetchImpl: async () => new Response(JSON.stringify({ listings: [row], total: 1 }), { status: 200, headers: { "content-type": "application/json" } }),
  });
  if (ex.expected === "accepted") {
    const res = await client.search({});
    expect(res.listings.length, ex.id).toBe(1);
    expect(res.rejected, ex.id).toBe(0);
    return;
  }
  const variants = ex.input.variants as readonly Record<string, unknown>[];
  for (const extra of variants) {
    const badRow = { ...row, ...extra };
    const badClient = createDirectoryClient({
      origin: "https://directory.example",
      fetchImpl: async () => new Response(JSON.stringify({ listings: [badRow], total: 1 }), { status: 200, headers: { "content-type": "application/json" } }),
    });
    const res = await badClient.search({});
    expect(res.listings.length, `${ex.id} ${JSON.stringify(extra)}`).toBe(0);
    expect(res.rejected, `${ex.id} ${JSON.stringify(extra)}`).toBe(1);
  }
}

function runCredentialRequirement(ex: SharedExample): void {
  const inp = ex.input;
  if (ex.id === "credential.requirement/age-default") {
    const limits = ageLimits(DEFAULT_AGES);
    expect(limits.domain, ex.id).toBe(ex.want?.domainSec);
    expect(limits.lei, ex.id).toBe(ex.want?.leiSec);
    return;
  }
  if (ex.id === "credential.requirement/age-not-offered") {
    for (const bad of inp.ages as readonly unknown[]) {
      const res = readAgeSetting({ all: bad });
      expectResultMatch(ex, res);
    }
    return;
  }
  if (ex.id === "credential.requirement/malformed") {
    for (const bad of inp.requirements as readonly unknown[]) {
      expectResultMatch(ex, describeRequirement(bad, "buyer"));
    }
    return;
  }
  if (ex.id === "credential.requirement/not-offered") {
    const base: BundleRequirement = { requirementVersion: "1", required: [{ scheme: "did", verificationRequired: false }], preferredPresentation: "any", primaryClaimSelector: "did" };
    const res = requirementFor(base, inp.choice as CredentialChoice, DEFAULT_AGES, inp.checkableNow as CheckableNow);
    expectResultMatch(ex, res);
    return;
  }
  if (ex.id === "credential.requirement/weaker-than-base") {
    const res = requirementFor(inp.requirement as BundleRequirement, { domain: false, lei: false, namesAccount: false }, DEFAULT_AGES, { registry: false, domain: null, lei: null });
    expectResultMatch(ex, res);
    return;
  }
  if (
    ex.id === "credential.requirement/base-controlled" ||
    ex.id === "credential.requirement/base-not-controlled" ||
    ex.id === "credential.requirement/asked-and-missing" ||
    ex.id === "credential.requirement/asked-and-not-readable" ||
    ex.id === "credential.requirement/not-asked-changes-nothing"
  ) {
    const bundle = inp.bundle as IdentityBundle;
    const requirement = inp.requirement as CompositeBundleRequirement;
    const controlled = inp.controlled === true;
    const domainReq = requirement.required.find((m) => m.scheme === "domain" && m.verificationRequired);
    if (ex.id === "credential.requirement/not-asked-changes-nothing") {
      const decisions = inp.domainDecisions as VerificationDecision[];
      const got = decisions.map((decision) =>
        aggregatePresenceAwareCompositeVerification({
          bundle,
          requirement,
          evaluatedAt: bundle.presentedAt,
          presentedClaimControlled: controlled,
          verified: [{ requirement: { scheme: "domain", verificationRequired: true }, decision, claimRef: "domain:shop.example" }],
        }),
      );
      expect(got, ex.id).toStrictEqual(ex.want?.decisions);
      return;
    }
    const verified = domainReq && typeof inp.domainDecision === "string"
      ? [{ requirement: domainReq, decision: inp.domainDecision as VerificationDecision, claimRef: "domain:shop.example" }]
      : [];
    const decision = aggregatePresenceAwareCompositeVerification({
      bundle,
      requirement,
      evaluatedAt: bundle.presentedAt,
      presentedClaimControlled: controlled,
      verified,
    });
    expect(decision, ex.id).toBe(ex.want?.decision);
    return;
  }
  throw new Error(`unexpected credential.requirement row: ${ex.id}`);
}

const CRED_KEYPAIR = (() => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const hex = Buffer.from(rawPublicKey(publicKey)).toString("hex");
  return {
    hex,
    signRaw: (message: Uint8Array): Uint8Array => nodeSign(null, message, privateKey),
  };
})();

const CRED_OTHER_KEYPAIR = (() => {
  const { publicKey } = generateKeyPairSync("ed25519");
  return { hex: Buffer.from(rawPublicKey(publicKey)).toString("hex") };
})();

const LIVE_DOMAIN_RECIPE: DomainRecipe = {
  recipe: { ...IN_CODE_RECIPES.domain, availability: "live" },
  source: "in-code",
  signedBy: CRED_KEYPAIR.hex,
};

function makeProofPayload(hostname: string, account: string): string {
  const message = Buffer.from(`dacs-domain:v1:${hostname}:${account}`, "utf8");
  return `demos:dw2p:ed25519:${Buffer.from(CRED_KEYPAIR.signRaw(message)).toString("hex")}`;
}

function makeDomainBundle(
  account: string,
  domains: readonly { claim: string; metadata?: DemosGcrDomainMetadata }[],
  presentedAt = 1790000000000,
): IdentityBundle {
  const did = `did:demos:agent:${account}`;
  return {
    bundleVersion: "1",
    presentedBy: did,
    presentedAt,
    sessionNonce: "1".repeat(64),
    claims: [
      { ref: did },
      ...domains.map((d) => (d.metadata ? { ref: d.claim, metadata: { demosGcrDomain: d.metadata } } : { ref: d.claim })),
    ],
    presentation: { kind: "per-claim", signatures: [] },
  };
}

function domainMeta(hostname: string, account: string, txHash: string, blockNumber: number, recordedAt: number): DemosGcrDomainMetadata {
  return {
    context: "web2.domain",
    hostname,
    account,
    proofUrl: `https://${hostname}/.well-known/demos-cci.txt`,
    sourceTransaction: { txHash, blockNumber },
    recordedAt,
  };
}

function authenticatedDomainResolution(
  hostname: string,
  account: string,
  txHash: string,
  blockNumber: number,
  recordedAt: number,
): DemosGcrResolution {
  return {
    status: "authenticated",
    record: domainMeta(hostname, account, txHash, blockNumber, recordedAt),
    sourceAuthentication: {
      inclusionProofCoversTransaction: true,
      blockFinalized: true,
    },
    writerAuthorization: {
      writer: account,
      authorizedAccount: account,
    },
    validationProfile: {
      profile: "demos-web2-domain-v1",
      proofPayload: makeProofPayload(hostname, account),
    },
  };
}

async function runCredentialResult(ex: SharedExample): Promise<void> {
  const inp = ex.input;
  const SELLER_HEX = CRED_KEYPAIR.hex;
  const baseDeps = (overrides: Partial<CredentialReadDeps> = {}): CredentialReadDeps => ({
    listedLinks: async () => ({}),
    provenLink: async () => ({ status: "indeterminate", reason: "record-unavailable" }),
    savedPass: () => null,
    domainRecipe: LIVE_DOMAIN_RECIPE,
    ...overrides,
  });
  const baseInput = (bundle: IdentityBundle, signedBy: string, evaluatedAt: number, overrides: Record<string, unknown> = {}) => ({
    jobId: JOB_ID,
    checkedBy: SELLER,
    bundle,
    signedBy,
    requiredDomainMethod: "demos-gcr-domain" as string | null,
    limits: { domain: 7776000, lei: 7776000 },
    earlier: null,
    evaluatedAt,
    acceptInCode: true,
    ...overrides,
  });

  if (ex.id.startsWith("credential.result/lei-")) {
    const recipe = {
      recipeVersion: 1,
      scheme: "lei",
      defaultMethod: { kind: "consensus-backed-proxy" },
      defaultMaxAgeSec: 31536000,
      availability: "live",
      governance: { anchoring: "single-signer" },
    };
    const data = typeof inp.leiStatus === "string"
      ? { legalName: "Example Ltd", registrationStatus: inp.leiStatus, jurisdiction: "GB" }
      : null;
    const decision = inp.httpStatus === 500 ? "error"
      : inp.httpStatus === 404 ? "fail"
      : inp.leiStatus === "ISSUED" ? "pass"
      : inp.leiStatus === "LAPSED" ? "indeterminate"
      : "fail";
    const cred = leiCredential(
      inp.claim as string,
      {
        decision,
        status: typeof inp.httpStatus === "number" ? inp.httpStatus : 200,
        data,
        provable: inp.proven === true,
        fetchedAt: 1790000000000,
        verifiedAt: 1790000000000,
        readFor: JOB_ID,
      },
      recipe,
      7776000,
    );
    expect(cred.decision, ex.id).toBe(ex.want?.decision);
    expect(cred.reason, ex.id).toBe(ex.want?.reason);
    expect(cred.controlled, ex.id).toBe(ex.want?.controlled);
    return;
  }
  if (ex.id === "credential.result/domain-first-second-after-limit" || ex.id === "credential.result/domain-last-second-of-limit") {
    const verifiedAt = inp.verifiedAt as number;
    const limitSec = inp.limitSec as number;
    const recipeMaxAgeSec = inp.recipeMaxAgeSec as number;
    const cred = { decision: "pass" as const, reason: "authenticated" as const, validUntil: verifiedAt + recipeMaxAgeSec * 1000, countsUntil: verifiedAt + limitSec * 1000 };
    const counts = credentialAt(cred, inp.atMs as number);
    expect(cred.decision, ex.id).toBe(ex.want?.decision);
    expect(counts, ex.id).toStrictEqual(ex.want?.counts);
    return;
  }
  if (ex.id === "credential.result/domain-at-age-limit" || ex.id === "credential.result/domain-over-age-limit") {
    const verifiedAt = inp.verifiedAt as number;
    const recipeMaxAgeSec = inp.recipeMaxAgeSec as number;
    const validUntil = verifiedAt + recipeMaxAgeSec * 1000;
    const counts = credentialAt({ decision: "pass", reason: "authenticated", validUntil, countsUntil: validUntil }, inp.atMs as number);
    expect(counts.decision, ex.id).toBe(ex.want?.decision);
    expect(counts.reason, ex.id).toBe(ex.want?.reason);
    return;
  }
  if (ex.id === "credential.result/kept-pass-used") {
    const account = "b3d7b873975f8dc3a4f060ae4b7f237478471ead6d94934608809c736b1da36e";
    const verifiedAt = (inp.verifiedAt as number | undefined) ?? 1790000000000;
    const pass: SavedPass = {
      checkedBy: BUYER,
      claim: inp.claim as string,
      method: "demos-gcr-domain",
      recipeVersion: 1,
      recipeSource: "in-code",
      account,
      data: { hostname: "shop.example", recordedAt: verifiedAt },
      verifiedAt,
      validUntil: 1821536000000,
      fetchedAt: verifiedAt,
      readFor: inp.keptFromJob as string,
      result: null,
    };
    const used = usablePass(pass, {
      checkedBy: BUYER,
      claim: inp.claim as string,
      method: "demos-gcr-domain",
      recipeVersion: 1,
      recipeSource: "in-code",
      account,
      named: { hostname: "shop.example", recordedAt: verifiedAt },
      limitSec: (inp.limitSec as number | undefined) ?? 7776000,
      demanded: false,
      at: (inp.atMs as number | undefined) ?? 1790086400000,
    });
    expect(used !== null, ex.id).toBe(true);
    expect(used?.readFor, ex.id).toBe(ex.want?.readFor);
    return;
  }
  if (ex.id === "credential.result/account-listed" || ex.id === "credential.result/account-not-read") {
    const claim = inp.claim as string;
    const bundle = makeDomainBundle(SELLER_HEX, [{ claim }]);
    const listed = inp.nodeListsClaim === true;
    const answer = await readCredentials(
      baseInput(bundle, SELLER_HEX, 1790000000000, { requiredDomainMethod: null }),
      baseDeps({
        listedLinks: async () => {
          if (!listed) throw new Error("offline");
          const [, platform, username] = claim.split(":");
          return {
            result: 200,
            response: { web2: { [platform!]: [{ username: username! }] } },
          };
        },
      }),
    );
    const entry = answer.read.credentials.find((c) => c.claim === claim) as ClaimedCredential;
    expect(entry.standing, ex.id).toBe(ex.want?.standing);
    expect(entry.note, ex.id).toBe(ex.want?.note);
    expect("decision" in entry, ex.id).toBe(false);
    return;
  }
  if (ex.id === "credential.result/domain-proven" || ex.id === "credential.result/domain-other-account") {
    const rawBundle = inp.bundle as IdentityBundle;
    const claim = inp.claim as string;
    const rawSignedBy = rawBundle.presentedBy.slice("did:demos:agent:".length);
    const rawMeta = (rawBundle.claims.find((c) => c.ref === claim)?.metadata as { demosGcrDomain: DemosGcrDomainMetadata }).demosGcrDomain;
    const rawRecAccount = typeof inp.recordAccount === "string" ? inp.recordAccount.replace(/^0x/, "") : rawMeta.account;
    const sameAccount = rawSignedBy === rawRecAccount;
    expect(sameAccount, ex.id).toBe(ex.id === "credential.result/domain-proven");
    // Swap the actor's public key for the ephemeral test keypair so proofPayload verifies locally.
    const signedBy = sameAccount ? CRED_KEYPAIR.hex : CRED_OTHER_KEYPAIR.hex;
    const recAccount = CRED_KEYPAIR.hex;
    const meta: DemosGcrDomainMetadata = { ...rawMeta, account: recAccount };
    const bundle = makeDomainBundle(signedBy, [{ claim, metadata: meta }], rawBundle.presentedAt);
    const limitSec = typeof inp.limitSec === "number" ? inp.limitSec : 7776000;
    const atMs = typeof inp.atMs === "number" ? inp.atMs : meta.recordedAt + 1000;
    const answer = await readCredentials(
      baseInput(bundle, signedBy, atMs, { limits: { domain: limitSec, lei: 7776000 } }),
      baseDeps({
        provenLink: async (src) => authenticatedDomainResolution(meta.hostname, recAccount, src.txHash, src.blockNumber, meta.recordedAt),
      }),
    );
    const entry = answer.read.credentials.find((c) => c.claim === claim) as CheckedCredential;
    expect(entry.decision, ex.id).toBe(ex.want?.decision);
    expect(entry.reason, ex.id).toBe(ex.want?.reason);
    expect(entry.controlled, ex.id).toBe(ex.want?.controlled);
    if (ex.want?.verifiedAt !== undefined) expect(entry.verifiedAt, ex.id).toBe(ex.want.verifiedAt);
    if (ex.want?.validUntil !== undefined) expect(entry.validUntil, ex.id).toBe(ex.want.validUntil);
    if (ex.want?.countsUntil !== undefined) expect(entry.countsUntil, ex.id).toBe(ex.want.countsUntil);
    return;
  }
  if (ex.id === "credential.result/domain-record-differs") {
    const claim = inp.claim as string;
    const host = claim.slice("domain:".length);
    const claimedTx = inp.claimedTx as string;
    const recordedTx = inp.recordedTx as string;
    const bundle = makeDomainBundle(SELLER_HEX, [{ claim, metadata: domainMeta(host, SELLER_HEX, claimedTx, 10, 1790000000000) }]);
    const answer = await readCredentials(
      baseInput(bundle, SELLER_HEX, 1790000001000),
      baseDeps({ provenLink: async () => authenticatedDomainResolution(host, SELLER_HEX, recordedTx, 10, 1790000000000) }),
    );
    const entry = answer.read.credentials.find((c) => c.claim === claim) as CheckedCredential;
    expect(entry.decision, ex.id).toBe(ex.want?.decision);
    expect(entry.reason, ex.id).toBe(ex.want?.reason);
    expect(entry.controlled, ex.id).toBe(ex.want?.controlled);
    return;
  }
  if (
    ex.id === "credential.result/domain-no-answer" ||
    ex.id === "credential.result/domain-not-provable" ||
    ex.id === "credential.result/domain-unlinked"
  ) {
    const claim = inp.claim as string;
    const host = claim.slice("domain:".length);
    const tx = "c".repeat(64);
    const bundle = makeDomainBundle(SELLER_HEX, [{ claim, metadata: domainMeta(host, SELLER_HEX, tx, 10, 1790000000000) }]);
    const resolution: DemosGcrResolution = ex.id === "credential.result/domain-unlinked"
      ? { status: "indeterminate", reason: "no-longer-recorded" }
      : ex.id === "credential.result/domain-not-provable"
        ? { status: "indeterminate", reason: "record-not-provable" }
        : { status: "indeterminate", reason: "record-unavailable" };
    const answer = await readCredentials(
      baseInput(bundle, SELLER_HEX, 1790000001000),
      baseDeps({
        provenLink: async () => {
          if (ex.id === "credential.result/domain-no-answer") throw new Error("offline");
          return resolution;
        },
      }),
    );
    const entry = answer.read.credentials.find((c) => c.claim === claim) as CheckedCredential;
    expect(entry.decision, ex.id).toBe(ex.want?.decision);
    expect(entry.reason, ex.id).toBe(ex.want?.reason);
    expect(entry.controlled, ex.id).toBe(ex.want?.controlled);
    return;
  }
  if (ex.id === "credential.result/domain-without-recipe") {
    const claim = inp.claim as string;
    const host = claim.slice("domain:".length);
    const bundle = makeDomainBundle(SELLER_HEX, [{ claim, metadata: domainMeta(host, SELLER_HEX, "c".repeat(64), 10, 1790000000000) }]);
    let fetched = false;
    const answer = await readCredentials(
      baseInput(bundle, SELLER_HEX, 1790000001000),
      baseDeps({
        domainRecipe: inCodeDomainRecipe(null),
        provenLink: async () => {
          fetched = true;
          return authenticatedDomainResolution(host, SELLER_HEX, "c".repeat(64), 10, 1790000000000);
        },
      }),
    );
    const entry = answer.read.credentials.find((c) => c.claim === claim) as CheckedCredential;
    expect(entry.decision, ex.id).toBe(ex.want?.decision);
    expect(entry.reason, ex.id).toBe(ex.want?.reason);
    expect(entry.controlled, ex.id).toBe(ex.want?.controlled);
    expect(fetched, ex.id).toBe(ex.want?.fetched);
    return;
  }
  if (ex.id === "credential.result/domain-read-again") {
    const claim = inp.claim as string;
    const host = claim.slice("domain:".length);
    const tx = "c".repeat(64);
    const verifiedAt = inp.verifiedAt as number;
    const limitSec = inp.limitSec as number;
    const bundle = makeDomainBundle(SELLER_HEX, [{ claim, metadata: domainMeta(host, SELLER_HEX, tx, 10, verifiedAt) }]);
    const deps = baseDeps({ provenLink: async () => authenticatedDomainResolution(host, SELLER_HEX, tx, 10, verifiedAt) });
    const first = (await readCredentials(baseInput(bundle, SELLER_HEX, inp.firstReadAtMs as number, { limits: { domain: limitSec, lei: 7776000 } }), deps))
      .read.credentials.find((c) => c.claim === claim) as CheckedCredential;
    const second = (await readCredentials(baseInput(bundle, SELLER_HEX, inp.secondReadAtMs as number, { limits: { domain: limitSec, lei: 7776000 } }), deps))
      .read.credentials.find((c) => c.claim === claim) as CheckedCredential;
    expect(first.decision, ex.id).toBe(ex.want?.decision);
    expect(second.decision, ex.id).toBe(ex.want?.decision);
    expect(second.fetchedAt !== first.fetchedAt, ex.id).toBe(ex.want?.fetchedAtDiffers);
    expect(second.verifiedAt === first.verifiedAt, ex.id).toBe(ex.want?.sameVerifiedAt);
    expect(second.countsUntil === first.countsUntil, ex.id).toBe(ex.want?.sameCountsUntil);
    return;
  }
  if (ex.id === "credential.result/domain-linked-again") {
    const claim = inp.claim as string;
    const host = claim.slice("domain:".length);
    const newTx = inp.newTx as string;
    const newVerifiedAt = inp.newVerifiedAt as number;
    const bundle = makeDomainBundle(SELLER_HEX, [{ claim, metadata: domainMeta(host, SELLER_HEX, newTx, 20, newVerifiedAt) }]);
    const answer = await readCredentials(
      baseInput(bundle, SELLER_HEX, newVerifiedAt + 1000),
      baseDeps({ provenLink: async () => authenticatedDomainResolution(host, SELLER_HEX, newTx, 20, newVerifiedAt) }),
    );
    const entry = answer.read.credentials.find((c) => c.claim === claim) as CheckedCredential;
    expect(entry.decision, ex.id).toBe(ex.want?.decision);
    expect(entry.verifiedAt, ex.id).toBe(ex.want?.verifiedAt);
    return;
  }
  if (ex.id === "credential.result/fifth-domain") {
    const domains = inp.domains as readonly string[];
    const bundle = makeDomainBundle(
      SELLER_HEX,
      domains.map((claim, idx) => ({
        claim,
        metadata: domainMeta(claim.slice("domain:".length), SELLER_HEX, (idx + 1).toString(16).repeat(64), 10 + idx, 1790000000000),
      })),
    );
    const answer = await readCredentials(
      baseInput(bundle, SELLER_HEX, 1790000001000),
      baseDeps({
        provenLink: async (src) => {
          const idx = src.blockNumber - 10;
          const host = domains[idx]!.slice("domain:".length);
          return authenticatedDomainResolution(host, SELLER_HEX, src.txHash, src.blockNumber, 1790000000000);
        },
      }),
    );
    const domainCreds = answer.read.credentials.filter((c) => domains.includes(c.claim)) as CheckedCredential[];
    const fifth = domainCreds[ex.want?.index as number]!;
    expect(fifth.decision, ex.id).toBe(ex.want?.decision);
    expect(fifth.reason, ex.id).toBe(ex.want?.reason);
    return;
  }
  if (ex.id === "credential.result/kept-other-not-used") {
    const claim = inp.claim as string;
    const host = claim.slice("domain:".length);
    const tx = "c".repeat(64);
    const keptDecisions = inp.keptDecisions as readonly string[];
    const jobId = inp.jobId as string;
    const bundle = makeDomainBundle(SELLER_HEX, [{ claim, metadata: domainMeta(host, SELLER_HEX, tx, 10, 1790000000000) }]);
    for (const keptDecision of keptDecisions) {
      let fetched = false;
      const forgedSaved = {
        checkedBy: SELLER,
        claim,
        method: "demos-gcr-domain",
        recipeVersion: 1,
        recipeSource: "in-code",
        account: SELLER_HEX,
        data: { hostname: host },
        decision: keptDecision,
        verifiedAt: 1790000000000,
        validUntil: 1821536000000,
        fetchedAt: 1790000000000,
        readFor: inp.keptFromJob as string,
        result: null,
      } as unknown as SavedPass;
      const answer = await readCredentials(
        baseInput(bundle, SELLER_HEX, 1790000001000, { jobId }),
        baseDeps({
          savedPass: () => forgedSaved,
          provenLink: async () => {
            fetched = true;
            return authenticatedDomainResolution(host, SELLER_HEX, tx, 10, 1790000000000);
          },
        }),
      );
      const entry = answer.read.credentials.find((c) => c.claim === claim) as CheckedCredential;
      expect(entry.decision, `${ex.id}:${keptDecision}`).toBe(ex.want?.decision);
      expect(entry.readFor, `${ex.id}:${keptDecision}`).toBe(ex.want?.readFor);
      expect(fetched, `${ex.id}:${keptDecision}`).toBe(ex.want?.fetched);
    }
    return;
  }
  throw new Error(`unexpected credential.result row: ${ex.id}`);
}

const RUNNERS: Readonly<Record<string, (ex: SharedExample) => void | Promise<void>>> = {
  "bytes.raw": runBytesRaw,
  "bytes.hash": runBytesHash,
  "bytes.listing-size": runListingSize,
  "account.spelling": runAccountSpelling,
  "address.logical": runAddressLogical,
  "job.id": runJobId,
  "claim.canonical": runClaimRule,
  "claim.demos-agent": runClaimRule,
  "claim.unknown": runClaimRule,
  "amount.read": runAmountRead,
  "amount.write": runAmountWrite,
  "amount.units": runAmountUnits,
  "contract.refusal": runContractRefusal,
  "contract.policy": runContractPolicy,
  "admission.record": runAdmissionRecord,
  "profile.act": runProfileRule,
  "profile.job": runProfileRule,
  "profile.local": runProfileRule,
  "profile.parties": runProfileRule,
  "profile.peer": runProfileRule,
  "sign.pair": runSigningRule,
  "sign.two-part": runSigningRule,
  "sign.hash-tag": runSigningRule,
  "sign.unknown-pair": runSigningRule,
  "sign.cross-domain": runSigningRule,
  "sign.record-invalid": runSigningRule,
  "sign.value": runSignValue,
  "vet.presentation": runVetPresentation,
  "challenge.nonce": runChallengeNonce,
  "challenge.replace": runChallengeReplace,
  "directory.row": runDirectoryRow,
  "credential.requirement": runCredentialRequirement,
  "credential.result": runCredentialResult,
};

describe("shared examples v1 against finished programs", () => {
  it("runs every row with a program, accounts for the rest, and matches known differences exactly", async () => {
    const ran: string[] = [];
    const notRun: string[] = [];
    const differences: Record<string, string> = {};

    for (const ex of allExamples) {
      if (ex.id in NON_RUN_REASONS) {
        notRun.push(ex.id);
        continue;
      }
      const runner = RUNNERS[ex.rule];
      if (!runner) {
        throw new Error(`no runner and no non-run reason for ${ex.id} (${ex.rule})`);
      }
      ran.push(ex.id);
      try {
        await runner(ex);
      } catch (err) {
        differences[ex.id] = err instanceof Error ? err.message : String(err);
      }
    }

    expect(ran.length + notRun.length).toBe(allExamples.length);
    // 376 total: 364 run, 12 unrun (11 prompt.approval + credential.requirement/asked-and-too-old)
    expect(ran.length).toBe(364);
    expect(notRun.length).toBe(12);
    expect(notRun.sort()).toStrictEqual(Object.keys(NON_RUN_REASONS).sort());
    expect(Object.keys(differences).sort()).toStrictEqual(Object.keys(KNOWN_DIFFERENCES).sort());
  });
});
