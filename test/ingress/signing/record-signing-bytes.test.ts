// Gives signingBytesFor one record of every listed type, made and signed by the package's own signers with keys made
// in memory, and records that it has to refuse.
import { createHash } from "node:crypto";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { canonicalize } from "../../../src/canonical/jcs.js";
import { contentHash } from "../../../src/canonical/hash.js";
import { createFixedPriceAgreementSigningPlan } from "../../../src/negotiate/fixedPriceExchange.js";
import { evaluateRailAvailabilitySelection } from "../../../src/registry/railAvailability.js";
import { commitmentReceiptTime } from "../../../src/wire/commitment.js";
import * as validation from "../../../src/wire/validate.js";
import { WireError } from "../../../src/wire/index.js";
import { wireEnvelopeSigningBytes, type WireRequestPayload } from "../../../src/wire/envelope.js";
import { bytes, committedPurchase } from "../../wire/committedPurchaseFixture.js";
import {
  identityBundleHash, signComponentArtifact, siwdBundleResource, verifyComponentSignature, type ComponentSignature, type DomainSeparator,
  type IdentityBundle,
} from "../../../src/index.js";
import {
  isCompositeVerificationRecord, isFinalityCommitmentRecord, isIdentityBundle, isListing, isListingDraft, isPayeeBoundAgreementDocument,
  isReadableFinalityCommitmentRecord, isRevocationMarker, isSettlementEvidence, isVerifyResult,
} from "../../../src/artifacts/validators.js";
import { privateKeyFromSeed } from "../../../src/crypto/ed25519.js";
import { ed25519Verify, publicKeyFromRaw } from "../../../src/crypto/ed25519Verify.js";
import { DacsError } from "../../../src/errors.js";
import { capture } from "../../../src/ingress/v1/bytes/capture.js";
import type { Result } from "../../../src/ingress/v1/contract/types.js";
import { PLACEHOLDER_SIGNATURE_VALUE, signingBytesFor, type SigningRecordInput } from "../../../src/ingress/v1/signing/record-signing-bytes.js";
import { SIGNING_PAIRS, type SigningPair } from "../../../src/ingress/v1/signing/signing-bytes.js";
import { isRailDefinitionWire, isRecipeDescriptor } from "../../../src/registry/resolve.js";
import { SELLER, SELLER_SEED } from "../../helpers/durableFulfilmentHarness.js";
import { fixedSigningExamples, RUNS, text, type Used } from "./signer-runs.js";

type RecordType = SigningPair["recordType"];
type Json = Record<string, unknown>;
interface Kind {
  readonly domain: DomainSeparator;
  readonly passes: (record: unknown) => boolean;
  /** The member that holds the signature. */
  readonly signedIn: "signature" | "signatures" | "presentation";
  /** The member that names the version of the format, if the type has one. */
  readonly version?: string;
  /** Whether the record's own check takes a member it does not know. */
  readonly unknownMember: boolean;
}

// Written out by hand, not read from the table under test.
const KINDS: Readonly<Record<RecordType, Kind>> = {
  Listing: { domain: "dacs-listing:v1:", passes: isListing, signedIn: "signature", version: "dacsVersion", unknownMember: true },
  RevocationMarker: { domain: "dacs-revocation:v1:", passes: isRevocationMarker, signedIn: "signature", unknownMember: true },
  IdentityBundle: {
    domain: "dacs-bundle-presentation:v1:", passes: isIdentityBundle, signedIn: "presentation", version: "bundleVersion", unknownMember: true,
  },
  CompositeVerificationRecord: {
    domain: "dacs-composite:v1:", passes: isCompositeVerificationRecord, signedIn: "signature", version: "recordVersion", unknownMember: false,
  },
  RailDefinition: { domain: "dacs-rail:v1:", passes: isRailDefinitionWire, signedIn: "signature", unknownMember: false },
  PayeeBoundAgreementDocument: {
    domain: "dacs-payee-bound-agreement:v1:", passes: isPayeeBoundAgreementDocument, signedIn: "signatures",
    version: "payeeBoundAgreementVersion", unknownMember: true,
  },
  FinalityCommitmentRecord: {
    domain: "dacs-finality-commitment:v1:", passes: isReadableFinalityCommitmentRecord, signedIn: "signature",
    version: "finalityCommitmentVersion", unknownMember: true,
  },
  SettlementEvidence: {
    domain: "dacs-evidence:v1:", passes: isSettlementEvidence, signedIn: "signature", version: "evidenceVersion", unknownMember: true,
  },
  VerifyResult: { domain: "dacs-verifyresult:v1:", passes: isVerifyResult, signedIn: "signature", version: "resultVersion", unknownMember: false },
  RecipeDescriptor: { domain: "dacs-recipe:v1:", passes: (record) => isRecipeDescriptor(record as Json), signedIn: "signature", unknownMember: false },
};
const TYPES = Object.keys(KINDS) as RecordType[];
const named = (type: RecordType): string => `${type === "IdentityBundle" ? "an" : "a"} ${type}`;

const refused = (code: string) => ({ ok: false, error: { code, cause: "invalid", effect: "none", next: "stop" } });
const INVALID = refused("SIGNING-RECORD-INVALID");
const yes = (): boolean => true;
function given(result: Result<SigningRecordInput>): SigningRecordInput {
  if (!result.ok) throw new Error(`refused: ${result.error.code}`);
  return result.value;
}

const used = {} as Record<RecordType, Used>;
const recordOf = (type: RecordType): Json => structuredClone(used[type].record) as Json;
beforeAll(async () => {
  for (const type of TYPES) used[type] = await RUNS[type]();
});

/** The record without its signature members. */
const draftOf = (type: RecordType): Json =>
  Object.fromEntries(Object.entries(recordOf(type)).filter(([name]) => name !== KINDS[type].signedIn));
/** The record's signature members with the placeholder in place of each signature value. */
const placeholders = (type: RecordType): unknown => JSON.parse(
  JSON.stringify(recordOf(type)[KINDS[type].signedIn]),
  (key, value: unknown) => ((key === "value" || key === "signature") && typeof value === "string" ? PLACEHOLDER_SIGNATURE_VALUE : value),
);
/** The bytes that the existing signer hands to its wallet, or that the bundle's own resource text holds. */
async function existingBytes(type: RecordType, draft: Json): Promise<string> {
  if (type === "IdentityBundle") {
    return text(Buffer.from(siwdBundleResource(identityBundleHash(draft as unknown as IdentityBundle)).slice("dacs:".length), "hex"));
  }
  let seen = "";
  await signComponentArtifact(draft, KINDS[type].domain, {
    algorithm: "ed25519", signer: SELLER, sign: (bytes) => { seen = text(bytes); return new Uint8Array(64); },
  });
  return seen;
}

// Build the signed text directly from the fixed input, independently of the record hash and signing helpers.
function referenceBytes(domain: string, record: unknown, omitted: string[]): Buffer {
  const scope = Object.fromEntries(Object.entries(record as Json).filter(([name]) => !omitted.includes(name)));
  const digest = createHash("sha256").update(canonicalize(scope)).digest("hex");
  return Buffer.concat([Buffer.from(domain, "utf8"), Buffer.from(digest, "ascii")]);
}

describe("fixed purchase messages", () => {
  let examples: Awaited<ReturnType<typeof fixedSigningExamples>>;
  beforeAll(async () => { examples = await fixedSigningExamples(); });

  it.each(TYPES)("matches every byte given to the signer or verifier of %s", (type) => {
    const { domain, passes } = KINDS[type];
    const { record, bytes: observed } = examples[type];
    const expected = referenceBytes(domain, record, type === "IdentityBundle" ? ["presentation"] : ["signature", "signatures"]);
    expect(Buffer.from(given(signingBytesFor(record, type, passes)).bytes)).toStrictEqual(expected);
    expect(observed.length).toBeGreaterThan(0);
    for (const message of observed) expect(Buffer.from(message, "latin1")).toStrictEqual(expected);
  });

  it("matches the payment evidence as well as delivery evidence", () => {
    const { jobId, observedAt, signature } = examples.SettlementEvidence.record as Json;
    const payment = {
      evidenceVersion: "1", jobId, phase: "pay-dem", outcome: "success", observedAt, signature,
      paymentTxRefs: [{ kind: "demos", txHash: "a".repeat(64), blockNumber: 1 }],
      paymentAmount: { currency: "DEM", amount: "1" },
      settlementFinality: { model: "bft-final", finalityObservedAt: observedAt },
    };
    const input = given(signingBytesFor(payment, "SettlementEvidence", isSettlementEvidence));
    expect(Buffer.from(input.bytes)).toStrictEqual(referenceBytes("dacs-evidence:v1:", payment, ["signature", "signatures"]));
  });

  it("matches the audit source commitment sent to the signer", () => {
    const { record, bytes: observed } = examples.audit;
    const expected = referenceBytes("dacs-x-seller-fulfilment-audit-source:v1:", record, ["signature"]);
    expect(observed.map(message => Buffer.from(message, "latin1"))).toStrictEqual([expected]);
  });

  it("covers the complete request and response payloads", async () => {
    const { scope } = await committedPurchase();
    const request: WireRequestPayload = {
      ...scope.request, version: "1", kind: "request", method: "POST", path: "/dacs/v1/commitments",
      seller: scope.seller, listingPin: scope.listingPin, profile: scope.binding.profile,
      bodyHash: createHash("sha256").update(canonicalize(scope.request)).digest("hex"),
      nonce: Buffer.alloc(16, 1).toString("base64url"), expiresAt: scope.now + 1_000,
    };
    const requestHash = createHash("sha256").update(canonicalize(request)).digest("hex");
    const response = { ...request, kind: "response" as const, requestHash, status: 200 };
    for (const payload of [request, response]) {
      const expected = Buffer.from(`dacs-seller-http:v1:${payload.kind}:${canonicalize(payload)}`, "utf8");
      expect(wireEnvelopeSigningBytes(payload)).toStrictEqual(expected);
    }
  });
});

describe("signing bytes of a whole record", () => {
  it("has one row here for every listed type", () => {
    expect(TYPES).toEqual(SIGNING_PAIRS.map((row) => row.recordType));
  });

  for (const type of TYPES) {
    const { domain, passes, signedIn, version, unknownMember } = KINDS[type];

    it(`a valid ${type} is signed over the bytes of its existing signer, before and after it is signed`, () => {
      const input = given(signingBytesFor(recordOf(type), type, passes));
      expect(input.pair).toStrictEqual({ recordType: type, domain });
      expect(Object.getPrototypeOf(input.bytes)).toBe(Uint8Array.prototype);
      expect(used[type].bytes.length).toBeGreaterThan(0);
      for (const bytes of used[type].bytes) expect(text(input.bytes)).toBe(bytes);
      expect(text(input.bytes)).toBe(domain + input.recordHash);
      const draft = draftOf(type);
      const withPlaceholder = (record: unknown): boolean => passes({ ...(record as Json), [signedIn]: placeholders(type) });
      const draftInput = given(signingBytesFor(draft, type, withPlaceholder));
      expect({ pair: draftInput.pair, recordHash: draftInput.recordHash, bytes: draftInput.bytes })
        .toStrictEqual({ pair: input.pair, recordHash: input.recordHash, bytes: input.bytes });
      expect(draftInput.record).toStrictEqual(draft);
      expect(input.record).toStrictEqual(recordOf(type));
      expect(Object.isFrozen(input.record)).toBe(true);
      expect(signingBytesFor(draft, type, passes)).toStrictEqual(INVALID);
    });

    it(`a record of another type or version has no signed bytes as ${named(type)}`, () => {
      for (const other of TYPES) {
        if (other !== type) expect(signingBytesFor(recordOf(other), type, passes), other).toStrictEqual(INVALID);
      }
      if (version !== undefined) {
        const record = recordOf(type);
        expect(record[version]).toBe("1");
        expect(signingBytesFor({ ...record, [version]: "2" }, type, passes)).toStrictEqual(INVALID);
      }
    });

    it(`a member that the SDK does not know ${unknownMember ? "is in the signed bytes of" : "is refused by the check of"} ${named(type)}`, async () => {
      const draft = { ...draftOf(type), laterMember: { x: [true] } };
      const result = signingBytesFor({ ...recordOf(type), laterMember: { x: [true] } }, type, passes);
      if (!unknownMember) return expect(result).toStrictEqual(INVALID);
      expect(text(given(result).bytes)).toBe(await existingBytes(type, draft));
      expect(used[type].bytes).not.toContain(text(given(result).bytes));
    });

    it(`${named(type)} whose text names a member twice is refused where its text is read`, () => {
      const record = recordOf(type);
      const [name, value] = Object.entries(record)[0]!;
      const twice = `{${JSON.stringify(name)}:${JSON.stringify(value)},${JSON.stringify(record).slice(1)}`;
      expect(capture(new TextEncoder().encode(twice))).toStrictEqual(refused("DUPLICATE-MEMBER"));
    });

    it(`a value without a canonical form of its own ${type === "IdentityBundle" ? "gives the existing bytes of" : "is refused in"} ${named(type)}`, async () => {
      for (const value of [-0, undefined]) {
        const changed = { ...draftOf(type), laterMember: value };
        const result = signingBytesFor(changed, type, yes);
        if (type === "IdentityBundle") {
          expect(text(given(result).bytes)).toBe(await existingBytes(type, changed));
        } else {
          await expect(existingBytes(type, changed)).rejects.toThrow(DacsError);
          expect(result).toStrictEqual(INVALID);
        }
      }
    });

    it(`the placeholder is not in what is signed for ${named(type)}, and a reader does not take it for a signature`, async () => {
      const draft = draftOf(type);
      const before = JSON.stringify(draft);
      const filled = { ...draft, [signedIn]: placeholders(type) };
      expect(JSON.stringify(filled)).toContain(PLACEHOLDER_SIGNATURE_VALUE);
      const result = signingBytesFor(draft, type, (copy) => passes(Object.assign(copy as Json, { [signedIn]: placeholders(type) })));
      const { bytes } = given(result);
      expect(JSON.stringify(result) + text(bytes)).not.toContain(PLACEHOLDER_SIGNATURE_VALUE);
      expect(JSON.stringify(draft)).toBe(before);
      expect(text(given(signingBytesFor(filled, type, passes)).bytes)).toBe(text(bytes));

      // A private key verifies as its public key.
      const keyOf = (claim: string) =>
        claim === SELLER ? privateKeyFromSeed(SELLER_SEED) : publicKeyFromRaw(Buffer.from(claim.slice(-64), "hex"));
      if (signedIn === "signature") {
        const read = async (record: Json) => (await verifyComponentSignature(record, domain, {
          isSignerAuthorized: () => true,
          resolvePublicKey: ({ signer }) => keyOf(signer),
          verify: ({ signedBytes, signature, publicKey }) => ed25519Verify(signedBytes, Buffer.from(signature.value, "base64url"), publicKey),
        })).status;
        expect([await read(draft), await read(filled), await read(recordOf(type))]).toEqual(["missing", "invalid", "valid"]);
      } else {
        const record = recordOf(type);
        const signers = signedIn === "signatures"
          ? (record.signatures as (ComponentSignature & { party: string })[]).map(({ party, value }) => ({ claim: party, value }))
          : [{ claim: record.presentedBy as string, value: undefined }];
        for (const { claim, value } of signers) {
          expect(ed25519Verify(bytes, Buffer.from(PLACEHOLDER_SIGNATURE_VALUE, "base64url"), keyOf(claim))).toBe(false);
          if (value !== undefined) expect(ed25519Verify(bytes, Buffer.from(value, "base64url"), keyOf(claim))).toBe(true);
        }
      }
    });
  }

  it("the placeholder is the text of 64 zero bytes", () => {
    expect(PLACEHOLDER_SIGNATURE_VALUE).toBe(Buffer.alloc(64).toString("base64url"));
  });

  it("the check decides what counts as signed: a draft check refuses a signed Listing, a strict check an unknown member", () => {
    const listing = recordOf("Listing");
    const draftInput = given(signingBytesFor(draftOf("Listing"), "Listing", isListingDraft));
    const signedInput = given(signingBytesFor(listing, "Listing", isListing));
    expect({ pair: draftInput.pair, recordHash: draftInput.recordHash, bytes: draftInput.bytes })
      .toStrictEqual({ pair: signedInput.pair, recordHash: signedInput.recordHash, bytes: signedInput.bytes });
    expect(draftInput.record).toStrictEqual(draftOf("Listing"));
    expect(signedInput.record).toStrictEqual(listing);
    expect(signingBytesFor(listing, "Listing", isListingDraft)).toStrictEqual(INVALID);
    const commitment = recordOf("FinalityCommitmentRecord");
    expect(signingBytesFor(commitment, "FinalityCommitmentRecord", isFinalityCommitmentRecord).ok).toBe(true);
    const later = { ...commitment, laterMember: 1 };
    expect(signingBytesFor(later, "FinalityCommitmentRecord", isFinalityCommitmentRecord)).toStrictEqual(INVALID);
  });

  it("a type that is not in the list of signing pairs is refused before the record is looked at", () => {
    let looks = 0;
    const record = { get entitlementVersion() { looks += 1; return "1"; } };
    const passes = (): boolean => { looks += 1; return true; };
    for (const type of ["EntitlementRecord", "AgreementDocument", "listing", "constructor", "", undefined, ["Listing"]]) {
      expect(signingBytesFor(record, type as RecordType, passes), String(type)).toStrictEqual(refused("SIGNING-PAIR-NOT-LISTED"));
    }
    expect(looks).toBe(0);
  });

  // The text of a control character has six bytes, so a short string fills the limit; "é" is one character of two bytes.
  const LARGEST: Json = { a: "\u0001".repeat(174_761) + "é" };
  const TOO_LARGE: Json = { a: `${LARGEST.a as string}x` };

  it("a record whose text has exactly the size limit gives signed bytes", () => {
    expect(Buffer.byteLength(JSON.stringify(LARGEST))).toBe(1_048_576);
    expect(signingBytesFor(LARGEST, "Listing", yes).ok).toBe(true);
  });

  for (const type of ["Listing", "IdentityBundle"] as const) {
    it(`${named(type)} over the size limit gives no signed bytes, and its own check is asked first`, () => {
      expect(Buffer.byteLength(JSON.stringify(TOO_LARGE))).toBe(1_048_577);
      expect(signingBytesFor(TOO_LARGE, type, yes)).toStrictEqual(refused("BYTE-LIMIT-EXCEEDED"));
      expect(signingBytesFor(TOO_LARGE, type, () => false)).toStrictEqual(INVALID);
    });
  }

  it("a value that is not an object gives no signed bytes, also when the check lets it through", () => {
    for (const type of TYPES) {
      for (const value of [null, undefined, 5, "x", [], () => 1, 1n]) {
        expect(signingBytesFor(value, type, yes), `${type} ${typeof value}`).toStrictEqual(INVALID);
      }
    }
  });
});

describe("the check that the caller brings", () => {
  it("is asked once, about a copy with the texts as they were given", () => {
    for (const type of TYPES) {
      const record = Object.freeze({ ...recordOf(type), laterMember: "e\u0301" });
      const seen: unknown[] = [];
      given(signingBytesFor(record, type, (copy) => seen.push(copy) === 1));
      expect(seen, type).toStrictEqual([record]);
      expect(seen[0], type).not.toBe(record);
    }
  });

  it("refuses a text that is not in its canonical spelling, as it does without this function", () => {
    const composed = { ...recordOf("VerifyResult"), identifier: "\u00e9.example" };
    const decomposed = { ...composed, identifier: "e\u0301.example" };
    expect([isVerifyResult(composed), isVerifyResult(decomposed)]).toEqual([true, false]);
    expect(signingBytesFor(composed, "VerifyResult", isVerifyResult).ok).toBe(true);
    expect(signingBytesFor(decomposed, "VerifyResult", isVerifyResult)).toStrictEqual(INVALID);
  });

  it("lets a record through only with the answer true", () => {
    const record = recordOf("Listing");
    const answers: unknown[] = [false, undefined, null, 0, 1, "", "true", {}, [], Object(true), Promise.resolve(true)];
    for (const answer of answers) {
      expect(signingBytesFor(record, "Listing", () => answer as boolean), String(answer)).toStrictEqual(INVALID);
    }
    expect(signingBytesFor(record, "Listing", yes).ok).toBe(true);
  });

  it("may throw, and the caller gets that error and no bytes", () => {
    for (const error of [new TypeError("no parties"), new DacsError("own check"), new DOMException("own check", "DataCloneError")]) {
      let thrown: unknown;
      try {
        signingBytesFor(recordOf("Listing"), "Listing", () => { throw error; });
      } catch (caught) {
        thrown = caught;
      }
      expect(thrown).toBe(error);
    }
  });

  it("changes neither the bytes nor the record by what it does to its copy", () => {
    for (const type of TYPES) {
      const record = recordOf(type);
      const before = JSON.stringify(record);
      const result = signingBytesFor(record, type, (copy) => {
        const own = copy as Json;
        for (const value of Object.values(own)) if (value !== null && typeof value === "object") Object.assign(value, { added: 1 });
        delete own[Object.keys(own)[0]!];
        return Object.assign(own, { signature: PLACEHOLDER_SIGNATURE_VALUE, laterMember: 1 }) !== null;
      });
      expect(text(given(result).bytes), type).toBe(used[type].bytes[0]);
      expect(JSON.stringify(record), type).toBe(before);
    }
  });

  it("changes no bytes when it reaches the record itself", () => {
    for (const type of TYPES) {
      const record = recordOf(type);
      const result = signingBytesFor(record, type, () => {
        for (const name of Object.keys(record)) record[name] = "changed";
        return true;
      });
      expect(text(given(result).bytes), type).toBe(used[type].bytes[0]);
    }
  });

  it("is not asked about a record that can answer each reading differently", () => {
    let asked = 0;
    const passes = (): boolean => { asked += 1; return true; };
    for (const type of TYPES) {
      let reads = 0;
      const next = (): number => (reads += 1);
      const record = recordOf(type);
      const changing = (target: object): object => new Proxy(target, {
        getOwnPropertyDescriptor: (from, name) => {
          const found = Reflect.getOwnPropertyDescriptor(from, name);
          return found && name === "n" ? { ...found, value: next() } : found;
        },
        get: (from, name) => (name === "n" ? next() : Reflect.get(from, name) as unknown),
      });
      for (const odd of [
        { ...record, get n() { return next(); } },
        { ...record, nested: { get n() { return next(); } } },
        changing({ ...record, n: 0 }),
        { ...record, nested: [changing({ n: 0 })] },
      ]) {
        expect(signingBytesFor(odd, type, passes), type).toStrictEqual(INVALID);
      }
    }
    expect(asked).toBe(0);
  });
});

const variedField = {
  Listing: "listingVersion", RevocationMarker: "revokedAt", IdentityBundle: "presentedAt",
  CompositeVerificationRecord: "generatedAt", RailDefinition: "railVersion",
  PayeeBoundAgreementDocument: "generatedAt", FinalityCommitmentRecord: "createdAt", SettlementEvidence: "observedAt",
} as const;

for (const type of Object.keys(variedField) as (keyof typeof variedField)[]) {
  for (let batch = 0; batch < 4; batch++) {
    it(`matches the signed scope of 500 seeded ${type} records in batch ${batch + 1}`, () => {
      const { domain, passes } = KINDS[type];
      const base = recordOf(type);
      const field = variedField[type];
      let seed = 0x7d13ab + batch;
      for (let i = 0; i < 500; i++) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const record = { ...base, [field]: Number(base[field]) + 1 + seed };
        const hash = type === "IdentityBundle" ? identityBundleHash(record as unknown as IdentityBundle) : contentHash(record);
        const input = given(signingBytesFor(record, type, passes));
        expect(text(input.bytes), String(i)).toBe(domain + hash);
      }
    });
  }
}

it("only builds a payee-bound signing plan for a complete Agreement draft", () => {
  const plan = (value: unknown) => createFixedPriceAgreementSigningPlan(value as Parameters<typeof createFixedPriceAgreementSigningPlan>[0]);
  const draft = draftOf("PayeeBoundAgreementDocument");
  expect(plan(draft).agreementHash).toBe(contentHash(draft));
  delete draft.terms;
  expect(() => plan(draft)).toThrow();
  for (const type of Object.keys(variedField) as RecordType[]) {
    if (type !== "PayeeBoundAgreementDocument") expect(() => plan(recordOf(type))).toThrow();
  }
});

it("refuses other record kinds as rails before checking signatures", () => {
  const authority = {
    stewardClaim: null, stewardPublicKey: null, pinnedRailDigest: null, sessionState: "new",
    operatorContext: { source: "local-operator-policy", production: true }, operatorPreflightOk: true,
  };
  for (const type of Object.keys(variedField) as RecordType[]) {
    const result = evaluateRailAvailabilitySelection(recordOf(type), authority);
    expect(result, type).toMatchObject(type === "RailDefinition"
      ? { decision: "indeterminate", reason: "steward-unavailable" }
      : { decision: "error", reason: "malformed-rail" });
  }
});

function doubled(value: object): Buffer {
  const [name, first] = Object.entries(value)[0]!;
  return Buffer.from(`{${JSON.stringify(name)}:${JSON.stringify(first)},${JSON.stringify(value).slice(1)}`);
}

it("stops a repeated member before checking that record or reading the receipt", async () => {
  const p = await committedPurchase();
  const read = vi.fn(() => "valid");
  const reader = Object.assign(read, { chainIdentity: p.scope.binding.profile.chainIdentity });
  const verify = vi.spyOn(validation, "verifyEd25519");
  try {
    for (const [part, priorChecks] of [["listing", 0], ["anchored", 1], ["agreement", 2]] as const) {
      verify.mockClear();
      const raw = (key: typeof part) => key === part ? doubled(p[key]) : bytes(p[key]);
      await expect(commitmentReceiptTime(raw("anchored"), raw("agreement"), raw("listing"), reader, p.scope))
        .rejects.toBeInstanceOf(WireError);
      expect(verify, part).toHaveBeenCalledTimes(priorChecks);
      expect(read).not.toHaveBeenCalled();
    }
  } finally {
    verify.mockRestore();
  }
});

it("stops a different record in the commitment after checking only the Listing", async () => {
  const p = await committedPurchase();
  const read = vi.fn(() => "valid");
  const reader = Object.assign(read, { chainIdentity: p.scope.binding.profile.chainIdentity });
  const verify = vi.spyOn(validation, "verifyEd25519");
  try {
    for (const record of [p.listing, p.agreement, recordOf("SettlementEvidence")]) {
      verify.mockClear();
      await expect(commitmentReceiptTime(bytes({ ...p.anchored, record }), bytes(p.agreement), bytes(p.listing), reader, p.scope))
        .rejects.toMatchObject({ code: "continuation_commitment_invalid" });
      expect(verify).toHaveBeenCalledTimes(1);
      expect(read).not.toHaveBeenCalled();
    }
  } finally {
    verify.mockRestore();
  }
});
